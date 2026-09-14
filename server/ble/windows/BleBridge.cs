// BulbRemote Bluetooth LE bridge for Windows.
//
// Node can't use Bluetooth on Windows (ARM64 especially) without native
// modules, so the server compiles this file with the C# compiler that ships
// with Windows (.NET Framework's csc.exe, C# 5) and runs it as a child
// process. It speaks JSON lines over stdin/stdout:
//
//   request  {"id":1,"cmd":"scan","durationMs":5000}
//   response {"id":1,"ok":true,...} or {"id":1,"ok":false,"error":"..."}
//   event    {"event":"advert",...} / {"event":"notify",...} / {"event":"connection",...}
//
// It knows nothing about cameras — scan, pair, connect, subscribe, write.
// The Sony protocol lives in sonyBleProtocol.js. C# 5 only: no string
// interpolation, no ?. operator.

using System;
using System.Collections.Generic;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using Windows.Devices.Bluetooth;
using Windows.Devices.Bluetooth.Advertisement;
using Windows.Devices.Bluetooth.GenericAttributeProfile;
using Windows.Devices.Enumeration;
using Windows.Foundation;
using Windows.Storage.Streams;

static class BleBridge {
  static readonly object OutLock = new object();
  static readonly JavaScriptSerializer Json = new JavaScriptSerializer();

  static BluetoothLEDevice device;
  static readonly Dictionary<string, GattCharacteristic> characteristics = new Dictionary<string, GattCharacteristic>();
  static readonly SemaphoreSlim gattLock = new SemaphoreSlim(1, 1);

  static void Main() {
    Console.OutputEncoding = new UTF8Encoding(false);
    Emit(new Dictionary<string, object> { { "event", "ready" }, { "version", 1 } });

    string line;
    while ((line = Console.In.ReadLine()) != null) {
      Dictionary<string, object> request;
      try {
        request = Json.Deserialize<Dictionary<string, object>>(line);
      } catch (Exception ex) {
        Emit(new Dictionary<string, object> { { "event", "log" }, { "message", "bad request: " + ex.Message } });
        continue;
      }
      // Requests run concurrently (a scan must not block a write); GATT
      // operations serialize themselves on gattLock.
      Task.Run(() => Handle(request));
    }
    // stdin closed: the server exited or killed us.
    Cleanup();
  }

  static async Task Handle(Dictionary<string, object> request) {
    object id = request.ContainsKey("id") ? request["id"] : null;
    try {
      string cmd = Str(request, "cmd");
      Dictionary<string, object> result;
      switch (cmd) {
        case "scan": result = await Scan(Int(request, "durationMs", 5000)); break;
        case "connect": result = await Connect(Str(request, "address"), Int(request, "timeoutMs", 15000)); break;
        case "subscribe": result = await Subscribe(Str(request, "service"), Str(request, "characteristic")); break;
        case "write": result = await Write(Str(request, "service"), Str(request, "characteristic"), Str(request, "data")); break;
        case "disconnect": Cleanup(); result = new Dictionary<string, object>(); break;
        case "status": result = Status(); break;
        default: throw new InvalidOperationException("unknown command " + cmd);
      }
      result["id"] = id;
      result["ok"] = true;
      Emit(result);
    } catch (Exception ex) {
      Emit(new Dictionary<string, object> { { "id", id }, { "ok", false }, { "error", Describe(ex) } });
    }
  }

  // ── Scan ──────────────────────────────────────────────────────────────────
  static async Task<Dictionary<string, object>> Scan(int durationMs) {
    var watcher = new BluetoothLEAdvertisementWatcher();
    watcher.ScanningMode = BluetoothLEScanningMode.Active;
    int count = 0;
    watcher.Received += (s, e) => {
      var manufacturer = new List<object>();
      foreach (var m in e.Advertisement.ManufacturerData) {
        manufacturer.Add(new Dictionary<string, object> { { "companyId", (int)m.CompanyId }, { "data", Hex(m.Data) } });
      }
      Interlocked.Increment(ref count);
      Emit(new Dictionary<string, object> {
        { "event", "advert" },
        { "address", e.BluetoothAddress.ToString("X12") },
        { "name", e.Advertisement.LocalName ?? "" },
        { "rssi", (int)e.RawSignalStrengthInDBm },
        { "manufacturerData", manufacturer },
      });
    };
    watcher.Start();
    if (watcher.Status == BluetoothLEAdvertisementWatcherStatus.Aborted) {
      throw new InvalidOperationException("Bluetooth scan could not start. Is Bluetooth turned on?");
    }
    await Task.Delay(durationMs);
    watcher.Stop();
    return new Dictionary<string, object> { { "adverts", count } };
  }

  // ── Connect + pair ────────────────────────────────────────────────────────
  static async Task<Dictionary<string, object>> Connect(string address, int timeoutMs) {
    Cleanup();
    ulong addr = Convert.ToUInt64(address.Replace(":", ""), 16);
    var dev = await WithTimeout(Await(BluetoothLEDevice.FromBluetoothAddressAsync(addr)), timeoutMs, "finding the device");
    if (dev == null) throw new InvalidOperationException("No Bluetooth LE device at " + address + ". Is the camera on and nearby?");

    bool newlyPaired = false;
    var pairing = dev.DeviceInformation.Pairing;
    if (!pairing.IsPaired) {
      if (!pairing.CanPair) throw new InvalidOperationException("The camera is not accepting pairing. Open its Bluetooth pairing screen and try again.");
      pairing.Custom.PairingRequested += (s, a) => a.Accept();
      Emit(new Dictionary<string, object> { { "event", "pairing" }, { "state", "requested" } });
      var paired = await WithTimeout(
        Await(pairing.Custom.PairAsync(DevicePairingKinds.ConfirmOnly, DevicePairingProtectionLevel.Encryption)),
        60000, "pairing (confirm on the camera)");
      if (paired.Status != DevicePairingResultStatus.Paired && paired.Status != DevicePairingResultStatus.AlreadyPaired) {
        dev.Dispose();
        throw new InvalidOperationException("Pairing failed: " + paired.Status);
      }
      newlyPaired = paired.Status == DevicePairingResultStatus.Paired;
    }

    dev.ConnectionStatusChanged += (s, a) => {
      Emit(new Dictionary<string, object> {
        { "event", "connection" },
        { "connected", s.ConnectionStatus == BluetoothConnectionStatus.Connected },
      });
    };
    device = dev;
    return new Dictionary<string, object> {
      { "name", dev.Name ?? "" },
      { "paired", true },
      { "newlyPaired", newlyPaired },
    };
  }

  // ── GATT ──────────────────────────────────────────────────────────────────
  static async Task<GattCharacteristic> GetCharacteristic(string service, string characteristic) {
    if (device == null) throw new InvalidOperationException("Not connected");
    string key = (service + "/" + characteristic).ToLowerInvariant();
    GattCharacteristic found;
    if (characteristics.TryGetValue(key, out found)) return found;

    var services = await WithTimeout(Await(device.GetGattServicesForUuidAsync(new Guid(service), BluetoothCacheMode.Uncached)), 15000, "reading camera services");
    if (services.Status != GattCommunicationStatus.Success) {
      throw new InvalidOperationException("Could not read camera services (" + services.Status + "). Is Bluetooth remote control turned on in the camera?");
    }
    if (services.Services.Count == 0) throw new InvalidOperationException("The camera does not offer the remote control service " + service + ".");

    var chars = await WithTimeout(Await(services.Services[0].GetCharacteristicsForUuidAsync(new Guid(characteristic), BluetoothCacheMode.Uncached)), 15000, "reading camera characteristics");
    if (chars.Status != GattCommunicationStatus.Success || chars.Characteristics.Count == 0) {
      throw new InvalidOperationException("Characteristic " + characteristic + " not available (" + chars.Status + ").");
    }
    found = chars.Characteristics[0];
    characteristics[key] = found;
    return found;
  }

  static async Task<Dictionary<string, object>> Subscribe(string service, string characteristic) {
    await gattLock.WaitAsync();
    try {
      var ch = await GetCharacteristic(service, characteristic);
      ch.ValueChanged += (s, a) => {
        Emit(new Dictionary<string, object> {
          { "event", "notify" },
          { "characteristic", characteristic },
          { "data", Hex(a.CharacteristicValue) },
        });
      };
      var status = await WithTimeout(
        Await(ch.WriteClientCharacteristicConfigurationDescriptorAsync(GattClientCharacteristicConfigurationDescriptorValue.Notify)),
        10000, "enabling notifications");
      if (status != GattCommunicationStatus.Success) throw new InvalidOperationException("Could not enable notifications (" + status + ").");
      return new Dictionary<string, object>();
    } finally {
      gattLock.Release();
    }
  }

  static async Task<Dictionary<string, object>> Write(string service, string characteristic, string hex) {
    await gattLock.WaitAsync();
    try {
      var ch = await GetCharacteristic(service, characteristic);
      var writer = new DataWriter();
      writer.WriteBytes(FromHex(hex));
      GattWriteResult result;
      try {
        result = await WithTimeout(
          Await(ch.WriteValueWithResultAsync(writer.DetachBuffer(), GattWriteOption.WriteWithResponse)),
          10000, "writing to the camera");
      } catch {
        Forget(service, characteristic);
        throw;
      }
      var response = new Dictionary<string, object> { { "status", result.Status.ToString() } };
      if (result.ProtocolError.HasValue) response["protocolError"] = (int)result.ProtocolError.Value;
      if (result.Status != GattCommunicationStatus.Success) {
        Forget(service, characteristic);
        string detail = result.ProtocolError.HasValue ? " protocol error 0x" + result.ProtocolError.Value.ToString("X2") : "";
        // 0x90 (144): alpharemote reports this from bonded cameras whose
        // Bluetooth remote setting is off.
        if (result.ProtocolError.HasValue && result.ProtocolError.Value == 0x90) {
          throw new InvalidOperationException("The camera refused the command (0x90). Turn on Bluetooth Rmt Ctrl in the camera's Network menu.");
        }
        throw new InvalidOperationException("Write failed (" + result.Status + detail + ").");
      }
      return response;
    } finally {
      gattLock.Release();
    }
  }

  // Newer Sony bodies send "service changed" right after connecting, which
  // invalidates cached handles; re-read them on the next attempt.
  static void Forget(string service, string characteristic) {
    characteristics.Remove((service + "/" + characteristic).ToLowerInvariant());
  }

  static Dictionary<string, object> Status() {
    return new Dictionary<string, object> {
      { "connected", device != null && device.ConnectionStatus == BluetoothConnectionStatus.Connected },
    };
  }

  static void Cleanup() {
    characteristics.Clear();
    if (device != null) {
      try { device.Dispose(); } catch { }
      device = null;
    }
  }

  // ── Helpers ───────────────────────────────────────────────────────────────
  // The WinRT await helpers in System.Runtime.WindowsRuntime need the Windows
  // SDK's unified Windows.winmd at compile time; this avoids that.
  static Task<T> Await<T>(IAsyncOperation<T> op) {
    var tcs = new TaskCompletionSource<T>();
    op.Completed = (o, status) => {
      if (status == AsyncStatus.Completed) tcs.TrySetResult(o.GetResults());
      else if (status == AsyncStatus.Error) tcs.TrySetException(o.ErrorCode);
      else tcs.TrySetCanceled();
    };
    return tcs.Task;
  }

  static async Task<T> WithTimeout<T>(Task<T> task, int ms, string what) {
    if (await Task.WhenAny(task, Task.Delay(ms)) != task) throw new TimeoutException("Timed out " + what + ".");
    return await task;
  }

  static void Emit(Dictionary<string, object> message) {
    string text = Json.Serialize(message);
    lock (OutLock) {
      Console.Out.WriteLine(text);
      Console.Out.Flush();
    }
  }

  static string Describe(Exception ex) {
    var agg = ex as AggregateException;
    if (agg != null && agg.InnerException != null) ex = agg.InnerException;
    if ((uint)ex.HResult == 0x8007048F) return "The Bluetooth device is not connected.";
    if ((uint)ex.HResult == 0x80070490) return "Bluetooth device not found.";
    if ((uint)ex.HResult == 0x8007001F || (uint)ex.HResult == 0x80070015) return "Bluetooth is off or unavailable.";
    return ex.Message;
  }

  static string Str(Dictionary<string, object> d, string key) {
    object v;
    if (!d.TryGetValue(key, out v) || v == null) throw new ArgumentException("missing " + key);
    return Convert.ToString(v);
  }

  static int Int(Dictionary<string, object> d, string key, int fallback) {
    object v;
    return d.TryGetValue(key, out v) && v != null ? Convert.ToInt32(v) : fallback;
  }

  static string Hex(IBuffer buffer) {
    var bytes = new byte[buffer.Length];
    DataReader.FromBuffer(buffer).ReadBytes(bytes);
    var sb = new StringBuilder(bytes.Length * 2);
    foreach (var b in bytes) sb.Append(b.ToString("x2"));
    return sb.ToString();
  }

  static byte[] FromHex(string hex) {
    var bytes = new byte[hex.Length / 2];
    for (int i = 0; i < bytes.Length; i++) bytes[i] = Convert.ToByte(hex.Substring(i * 2, 2), 16);
    return bytes;
  }
}

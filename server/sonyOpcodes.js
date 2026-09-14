// ⚠️ UNVERIFIED — Sony's official Camera Remote Command reference is
// corporate-customers-only (confirmed via their own FAQ), so this isn't
// something you can just register for as an individual. The realistic path
// to confirming these is:
//
//   1. Packet-capture Imaging Edge Mobile talking to the a7CR over Wi-Fi
//      (Wireshark, filtered on the camera's IP, port 15740) while triggering
//      a bulb shot yourself.
//   2. Cross-reference community reverse-engineering projects:
//      - github.com/gphoto/libgphoto2 (search "sony" in camlibs/ptp2)
//      - github.com/pixeltris/SonyAlphaUSB
//      - github.com/jakkuh/sony-alpha-python
//
// The values below are commonly cited across those projects for older Sony
// Alpha bodies. Treat them as a hypothesis to test, not a fact — the a7CR
// may use a newer command set (the SonyAlphaUSB README notes Sony's opcodes
// have shifted across camera generations).
export const SonyOpCode = {
  SDIO_CONNECT: 0x9201,
  SDIO_GET_EXT_DEVICE_INFO: 0x9202,
  SDIO_SET_EXT_DEVICE_PROP_VALUE: 0x9407,
  SDIO_CONTROL_DEVICE: 0x9404,
};

export const SonyDevicePropCode = {
  // Hypothesized "S1/S2" shutter button property — half-press/full-press/bulb.
  // CONFIRM before relying on it.
  SHUTTER_BUTTON: 0xd2c1,
};

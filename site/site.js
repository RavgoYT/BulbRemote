// BulbRemote website: Discord handle copy, staggered entrance, current year.

document.documentElement.classList.add('js');

document.getElementById('year').textContent = new Date().getFullYear();

// Discord has no public profile links for handles — copy the handle instead.
const discordBtn = document.getElementById('discordBtn');
discordBtn.addEventListener('click', async () => {
  const label = discordBtn.querySelector('span');
  const handle = discordBtn.dataset.handle;
  try {
    await navigator.clipboard.writeText(handle);
    label.textContent = 'Copied “ravgo”';
  } catch {
    label.textContent = `Discord: ${handle}`;
  }
  discordBtn.classList.add('copied');
  setTimeout(() => {
    label.textContent = `Discord · ${handle}`;
    discordBtn.classList.remove('copied');
  }, 1600);
});

// Cards and steps rise in as they scroll into view, 30 ms apart.
const revealables = document.querySelectorAll('.card, .steps li, .chips li');
revealables.forEach((el) => el.classList.add('reveal'));
if ('IntersectionObserver' in window) {
  const observer = new IntersectionObserver((entries) => {
    entries.forEach((entry) => {
      if (!entry.isIntersecting) return;
      const siblings = [...entry.target.parentElement.children];
      entry.target.style.animationDelay = `${siblings.indexOf(entry.target) * 30}ms`;
      entry.target.classList.add('in');
      observer.unobserve(entry.target);
    });
  }, { threshold: 0.15 });
  revealables.forEach((el) => observer.observe(el));
} else {
  revealables.forEach((el) => el.classList.add('in'));
}

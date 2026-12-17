const bestSellerTrack = document.querySelector('[data-best-seller-track]');

if (bestSellerTrack) {
  const cards = [...bestSellerTrack.querySelectorAll('[data-best-seller-card]')];
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  let activeIndex = 0;

  const paint = () => {
    const count = cards.length;
    cards.forEach((card, index) => {
      let offset = (index - activeIndex + count) % count;
      if (offset > count / 2) offset -= count;
      const slot = Math.abs(offset);
      card.dataset.position = slot > 2 ? 'hidden' : slot === 0 ? 'center' : `${offset < 0 ? 'left' : 'right'}-${slot}`;
      card.setAttribute('aria-hidden', slot > 2 ? 'true' : 'false');
      card.inert = slot > 2;
    });
  };

  const move = direction => {
    if (cards.length < 2) return;
    activeIndex = (activeIndex + direction + cards.length) % cards.length;
    paint();
  };

  bestSellerTrack.addEventListener('keydown', event => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    move(event.key === 'ArrowRight' ? 1 : -1);
  });

  let pointerStartX = 0;
  let dragDelta = 0;
  let activePointer = null;
  let dragged = false;

  bestSellerTrack.addEventListener('pointerdown', event => {
    if (event.button !== 0 || event.target.closest('button')) return;
    activePointer = event.pointerId;
    pointerStartX = event.clientX;
    dragDelta = 0;
    dragged = false;
  });
  bestSellerTrack.addEventListener('pointermove', event => {
    if (event.pointerId !== activePointer) return;
    dragDelta = event.clientX - pointerStartX;
    if (!dragged && Math.abs(dragDelta) > 7) {
      dragged = true;
      bestSellerTrack.classList.add('is-dragging');
      bestSellerTrack.setPointerCapture(event.pointerId);
    }
    if (dragged) bestSellerTrack.style.setProperty('--drag-shift', `${Math.max(-110, Math.min(110, dragDelta * 0.32))}px`);
  });
  const finishDrag = event => {
    if (event.pointerId !== activePointer) return;
    if (dragged) {
      if (Math.abs(dragDelta) > 48) move(dragDelta < 0 ? 1 : -1);
      bestSellerTrack.classList.remove('is-dragging');
      bestSellerTrack.style.removeProperty('--drag-shift');
      if (Math.abs(dragDelta) > 12) {
        bestSellerTrack.dataset.suppressClick = 'true';
        window.setTimeout(() => delete bestSellerTrack.dataset.suppressClick, 0);
      }
    }
    activePointer = null;
    dragDelta = 0;
    dragged = false;
  };
  bestSellerTrack.addEventListener('pointerup', finishDrag);
  bestSellerTrack.addEventListener('pointercancel', finishDrag);
  bestSellerTrack.addEventListener('lostpointercapture', finishDrag);
  bestSellerTrack.addEventListener('click', event => {
    if (bestSellerTrack.dataset.suppressClick !== 'true') return;
    event.preventDefault();
    event.stopPropagation();
  }, true);

  paint();
  if (cards.length > 1 && !reducedMotion) {
    window.setInterval(() => {
      if (!document.hidden && !bestSellerTrack.matches(':hover') && !bestSellerTrack.contains(document.activeElement)) move(1);
    }, 2000);
  }
}

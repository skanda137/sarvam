// Draws a number in white dots, like a kolam. Touching it scatters the dots; they walk back into place.

const GAP = 9;
const REACH = 46;

export function drawDots(canvas, text) {
  const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const context = canvas.getContext("2d");
  let dots = [];
  let pointer = null;
  let frame = 0;

  function layout() {
    const { width, height } = canvas.getBoundingClientRect();
    if (width === 0) return;
    const scale = Math.min(devicePixelRatio, 2);
    canvas.width = width * scale;
    canvas.height = height * scale;
    context.setTransform(scale, 0, 0, scale, 0, 0);

    const stencil = new OffscreenCanvas(Math.ceil(width), Math.ceil(height)).getContext("2d", { willReadFrequently: true });
    const size = Math.min(height * 1.08, width * (text.length > 1 ? 0.8 : 1.2));
    stencil.font = `800 ${size}px "Anek Latin"`;
    stencil.fontStretch = "expanded";
    stencil.textAlign = "center";
    stencil.textBaseline = "alphabetic";
    const box = stencil.measureText(text);
    stencil.fillText(text, width / 2, height / 2 + (box.actualBoundingBoxAscent - box.actualBoundingBoxDescent) / 2);
    const pixels = stencil.getImageData(0, 0, Math.ceil(width), Math.ceil(height));

    const old = dots;
    dots = [];
    for (let y = GAP / 2; y < height; y += GAP) {
      for (let x = GAP / 2; x < width; x += GAP) {
        if (pixels.data[(Math.floor(y) * pixels.width + Math.floor(x)) * 4 + 3] < 200) continue;
        const from = old[dots.length];
        dots.push({ homeX: x, homeY: y, x: from?.x ?? (still ? x : Math.random() * width), y: from?.y ?? (still ? y : Math.random() * height), vx: 0, vy: 0 });
      }
    }
    start();
  }

  function draw() {
    let moving = false;
    const { width, height } = canvas.getBoundingClientRect();
    context.clearRect(0, 0, width, height);
    context.fillStyle = "#fff";
    context.beginPath();
    for (const dot of dots) {
      if (!still) {
        dot.vx = (dot.vx + (dot.homeX - dot.x) * 0.045) * 0.82;
        dot.vy = (dot.vy + (dot.homeY - dot.y) * 0.045) * 0.82;
        if (pointer) {
          const dx = dot.x - pointer.x;
          const dy = dot.y - pointer.y;
          const distance = Math.hypot(dx, dy) || 1;
          if (distance < REACH) {
            dot.vx += (dx / distance) * (REACH - distance) * 0.22;
            dot.vy += (dy / distance) * (REACH - distance) * 0.22;
          }
        }
        dot.x += dot.vx;
        dot.y += dot.vy;
        moving ||= Math.abs(dot.vx) + Math.abs(dot.vy) > 0.05 || Math.abs(dot.homeX - dot.x) > 0.3;
      }
      context.moveTo(dot.x + 2.9, dot.y);
      context.arc(dot.x, dot.y, 2.9, 0, 7);
    }
    context.fill();
    frame = moving && canvas.isConnected ? requestAnimationFrame(draw) : 0;
  }

  function start() {
    if (frame === 0) frame = requestAnimationFrame(draw);
  }

  canvas.onpointermove = canvas.onpointerdown = (event) => {
    const box = canvas.getBoundingClientRect();
    pointer = { x: event.clientX - box.left, y: event.clientY - box.top };
    start();
  };
  canvas.onpointerleave = canvas.onpointerup = canvas.onpointercancel = () => (pointer = null);

  new ResizeObserver(layout).observe(canvas);
  document.fonts.load('800 100px "Anek Latin"').then(layout);
}

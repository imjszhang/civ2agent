// Small pen-and-ink illustrations, drawn in local world coordinates.
export type Brush = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
export function pen(c: Brush, d: Path2D | string, fill = "", stroke = "", width = 1) {
  const path = typeof d === "string" ? new Path2D(d) : d;
  if (fill) {
    c.fillStyle = fill;
    c.fill(path);
  }
  if (stroke) {
    c.strokeStyle = stroke;
    c.lineWidth = width;
    c.stroke(path);
  }
}
export function line(c: Brush, x: number, y: number, a: number, b: number, color: string, width = 1) {
  c.beginPath();
  c.moveTo(x, y);
  c.lineTo(a, b);
  c.strokeStyle = color;
  c.lineWidth = width;
  c.stroke();
}
export function oval(c: Brush, x: number, y: number, w: number, h: number, color: string) {
  c.beginPath();
  c.ellipse(x, y, w, h, 0, 0, Math.PI * 2);
  c.fillStyle = color;
  c.fill();
}

export function tree(c: Brush, rnd: () => number, jungle: boolean) {
  oval(c, 1.8, 0, 5.2, 1.7, "#42452655");
  line(c, 0, -5, 0, 0.8, "#614832", 1.3);
  if (jungle) {
    oval(c, 0, -6, 5, 5, "#295c46");
    oval(c, -1.2, -7, 3.5, 4.5, "#517341");
    oval(c, -2, -8, 2, 3, "#92a34e");
  } else {
    c.scale(1, 0.77 + rnd() * 0.41);
    const tone = ["#386044", "#537247", "#506842", "#678053"][Math.floor(rnd() * 4)];
    pen(c, "M0 -14L-3.4 -7H-2L-5 -2Q0 .4 5 -2L2 -7H3.4Z", tone, "#2c4934", 0.78);
    pen(c, "M0 -13L-2 -7H0L-3 -3L0 -4Z", "#b4b96d");
    line(c, 1, -7, 3, -4, "#315133", 0.7);
  }
}

export function peak(c: Brush, rnd: () => number, hill: boolean) {
  const h = 27 + rnd() * 14,
    w = 25 + rnd() * 11,
    tip = rnd() * 12 - 6;
  if (hill) {
    pen(c, "M-28 0 Q-17 -3 -10 -10 Q-1 -20 8 -12 Q19 -2 26 0 Q5 -6 -28 0", "#b19e60", "#886635", 1);
    pen(c, "M-25 -1Q-11 -5 -5 -14L1 -14Q-8 -3 -12 -3Z", "#f4de9d");
    for (let i = 0; i < 6; i++) line(c, i * 2, -14 + i, 10 + i * 2, -5 + i * 0.4, "#735332", 0.7);
    return;
  }
  const ridge = new Path2D();
  ridge.moveTo(-w, 0);
  for (const side of [-1, 1]) {
    for (let i = 0; i <= 12; i++) {
      const t = side < 0 ? 1 - i / 12 : i / 12;
      ridge.lineTo(t * side * w + tip * (1 - t), -h * (1 - t) + (i === 0 || i === 12 ? 0 : rnd() * 3 - 1.5));
    }
  }
  ridge.quadraticCurveTo(0, -4, -w, 0);
  pen(c, ridge, "#dac086", "#6a522e", 1.2);
  c.save();
  c.clip(ridge);
  pen(c, `M${tip} ${-h}L${w} 0H-5L2 -11L-1 -12Z`, "#8f794f");
  for (let j = 0; j < 13; j++) {
    const a = j / 13,
      y = -h * (1 - a),
      x = tip * (1 - a) + a * 4;
    line(c, x, y, x + w * (1 - a) * 0.71, y + h * (1 - a) * 0.9, "#55472e", 0.78);
    if (j < 8)
      line(
        c,
        tip * (1 - j * 0.08) - j * 1.65,
        -h * (0.77 - j * 0.088),
        -7 - j * 2.4,
        -h * (0.77 - j * 0.088) + 10,
        "#a68b54",
        0.8
      );
  }
  pen(c, `M${tip - 18} ${-h - 3}h30l7 22 -11 -8 -1 4 -5 -6 -6 10 -1 -5 -10 6Z`, "#fff0c5");
  c.restore();
}

export function farm(c: Brush, irrigated: boolean) {
  pen(c, "M-26 0L0 -13L26 0L0 13Z", irrigated ? "#a8a258" : "#c79a45", "#936531", 1.15);
  for (let i = 0; i < 10; i++)
    line(c, -24 + i * 2.55, -i * 1.29, i * 2.55, 12 - i * 1.29, irrigated ? "#e6dc83" : "#ffec9e", 1.6);
  pen(c, "M-26 0L0 13L26 0", "", irrigated ? "#408a85" : "#85602d", 1.6);
}

export function works(c: Brush, f: number) {
  if ((f & 12) === 8) {
    pen(c, "M-12 2L-6 -8L1 -11L9 -5L13 2Z", "#907755", "#674c32");
    pen(c, "M-5 2V-6H5V2Z", "#483722", "#e7c186", 1.7);
    line(c, -2, 5, 0, -4, "#59422d", 1.3);
    line(c, 4, 5, 2, -4, "#59422d", 1.3);
  }
  if ((f & 66) === 64) {
    pen(c, "M-10 2V-12H-7V-8H-4V-12H0V-8H4V-12H8V-8H11V2L0 6Z", "#f3d397", "#5e412e", 1.3);
    pen(c, "M-3 5V0A3 3 0 0 1 3 0V5Z", "#735036");
  }
  if (f & 128) {
    oval(c, 0, 2, 14, 6, "#a04328c9");
    pen(c, "M-4 -4L4 5M4 -4L-4 5", "", "#ffebbf", 2);
  }
}

function house(c: Brush, x: number, y: number, w: number, h: number, roof: string) {
  c.save();
  c.translate(x, y);
  pen(c, `M0 0V-${h}h${w}v${h}l-6 3Z`, "#fff1c4", "#69462a", 0.95);
  pen(c, `M${w - 6} 3l6 -3v-${h}l-6 3Z`, "#ac7040", "#6c482b", 0.8);
  pen(c, `M-1 -${h}l${w - 5} 3 7 -3 -5 -6 -${w - 7} -2Z`, roof, "#733821", 1);
  c.fillStyle = "#65432c";
  for (let j = 0; j < Math.max(1, Math.floor((w - 6) / 4)); j++)
    c.fillRect(1.5 + j * 4, -h + 3 + j * 0.5, 1.8, 3.5);
  c.restore();
}

export function flag(c: Brush, color: string, raise = 1) {
  line(c, 13, -15, 13, -55, "#573d23", 1.8);
  c.save();
  c.translate(0, (1 - raise) * 26);
  pen(c, "M14 -54Q23 -58 34 -51L29 -47L35 -42Q24 -48 14 -43Z", color, "#652f20", 0.95);
  c.restore();
  oval(c, 13, -55, 2, 2, "#79532f");
  oval(c, 13, -55, 1.35, 1.35, "#ffdf8a");
}

// The year changes the architectural illustration only. No style implies
// knowledge of a particular advance, building or foreign city's production.
function bellTower(c: Brush, roof: string) {
  pen(c, "M-15 0V-17L-7 -23H12L21 -13V0Z", "#fbe6ac", "#694827");
  pen(c, "M-18 -16L-9 -27H12L22 -15Z", roof, "#694827");
  pen(c, "M-11 0V-29L-4 -34L2 -29V0Z", "#fff2c4", "#694827");
  pen(c, "M-14 -29L-5 -43L4 -29Z", roof, "#694827");
  pen(c, "M-8 -17V-23Q-5 -27 -2 -23V-17Z M-8 0V-8Q-5 -14 -2 -8V0Z", "#694827");
  c.fillStyle = "#855939";
  for (let j = 0; j < 3; j++) c.fillRect(5 + j * 5, -12, 2.4, 7);
}

function skyline(c: Brush, roof: string, modern: boolean) {
  const heights = modern ? [25, 45, 33, 21] : [18, 30, 24, 16];
  for (const [i, h] of heights.entries()) {
    c.save();
    c.translate(-19 + i * 10, 0);
    pen(c, `M0 0V-${h}l8 -3 5 3V0Z`, "#f4dfad", "#684c32");
    pen(c, `M8 -${h + 3}l5 3V0H8Z`, "#836b4f");
    pen(c, `M0 -${h}l8 -3 5 3 -6 2Z`, roof, "#684c32", 0.7);
    c.fillStyle = modern ? "#466369" : "#875730";
    for (let y = -h + 4; y < -3; y += 5) {
      c.fillRect(1.5, y, 2, 2.8);
      c.fillRect(5, y, 2, 2.8);
    }
    if (modern && i === 1) line(c, 5, -h - 3, 5, -h - 10, "#5d4637", 1);
    c.restore();
  }
}

export function town(
  c: Brush,
  size: number,
  improvements: number,
  foreign: string | undefined,
  rise: number,
  year: number | null
) {
  const large = size >= 5 || improvements >= 3;
  const roof = foreign || "#b5462a";
  oval(c, 2, 1, 42, 10, "#58411b58");
  const n = Math.min(16, 5 + size + improvements);
  for (let i = 0; i < n; i++) {
    const h = 6 + ((i * 11) % 10) + (improvements > 6 && i > 3 ? 8 : 0);
    house(
      c,
      -33 + ((i * 17) % 57),
      -10 + i * 0.62,
      13 + ((i * 4) % 7),
      h,
      i % 2 ? roof : foreign ? "#25445f" : "#963625"
    );
  }
  pen(c, "M-39 -8L-16 -2L9 0L39 -7V1L8 9L-17 6L-39 1Z", "#e6bf7f", "#694827", 1.2);
  for (let j = 0; j < 15; j++) {
    c.fillStyle = "#785336";
    c.fillRect(j * 5 - 37, -5 + (1 - Math.abs(7 - j) / 7) * 7, 2.6, 4);
  }
  c.save();
  c.translate(-4, -4);
  if (!large) c.scale(0.66, 0.66);
  if (year != null && year >= 1800 && size >= 3) skyline(c, roof, year >= 1940 && large);
  else if (year != null && year >= 800) bellTower(c, roof);
  else {
    pen(c, "M-16 0V-23H13L20 -19V0Z", "#fff1c5", "#784c2d");
    pen(c, "M-19 -22L-3 -33L13 -22Z", "#f7dd99", "#80452b", 1.6);
    pen(c, "M-3 -33L9 -31L22 -20L13 -22Z", roof, "#723b23");
    c.fillStyle = "#805a32";
    c.fillRect(-17, -20, 30, 2);
    for (let j = 0; j < 6; j++) c.fillRect(-15 + j * 5, -17, 2.4, 14);
    c.fillRect(-20, -2, 38, 2);
  }
  c.restore();
  flag(c, foreign || "#ac311e", rise);
}

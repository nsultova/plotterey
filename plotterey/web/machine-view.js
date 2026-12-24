// The plotter drawn from above. Only the picture depends on these numbers, never where the pen lands.

/* AxiDraw SE/A3 from above, in mm, origin = tip of a vertical pen at Home.
   Published: 660 x 130 footprint, 430 x 297 travel. The rest is measured from two of the
   maker's photos, rectified with the 17 x 11 in sheet in them; good to about 5 mm. */
const M = {
  left: -130, right: 530, base: [-112, 526], front: -52, back: -114, feet: [[-57, 17], [454, 17]], foot: [-147, -17],
  box: 67, cap: 52, carriage: 94, carriageY: [-141, -25], arm: 38, armY: [-422, -24],
};

const rect = (x, y, w, h, radius, fill, extra = '') =>
  `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${radius}" fill="var(--${fill})" ${extra}/>`;
const edge = d => `<path d="${d}" stroke="var(--edge)" stroke-width="1" fill="none"/>`;
const screws = (...points) => points.map(([a, b]) => `<circle cx="${a}" cy="${b}" r="2" fill="var(--edge)"/>`).join('');

/**
 * head: where the pen is (machine mm). ghost: drawn faded, for the preview.
 * down/color: the pen touches the paper in this colour. unit: mm per screen pixel.
 * grab: the pen can be dragged. home: Home is clickable; needed: Home must be set.
 * rehome: offer the small "Set Home again" under Home.
 */
export function machineDrawing({ head: [x, y], ghost, down, color, unit, grab, home, needed, rehome }) {
  const grip = Math.max(50, 38 * unit);
  const label = Math.min(20, Math.max(12, 11 * unit));
  const ring = needed
    ? `<rect class="pulse" x="${M.left - 4}" y="-128" width="${M.box + 8}" height="74" rx="6" fill="none" stroke="var(--accent)" stroke-width="${2 * unit}"/>`
    : '';
  return `<g pointer-events="none" opacity="${ghost ? 0.5 : 1}">
 ${M.feet.map(([a, w]) => rect(a, M.foot[0], w, M.foot[1] - M.foot[0], 8.5, 'body2') + screws([a + w / 2, M.foot[1] - 14])).join('')}
 ${rect(M.base[0], M.back, M.base[1] - M.base[0], M.front - M.back, 2, 'body')}${edge('M-60-100H476M-60-86H476M-60-66H476')}
 <g id="home" pointer-events="${home ? 'all' : 'none'}"><title>${needed ? 'Set Home' : 'Send the pen home'}</title>${rect(M.left, -124, M.box, 66, 3, 'body2')}${screws([-122, -66], [-71, -66], [-122, -116], [-71, -116])}<text x="${M.left + M.box / 2}" y="${-91 + 4 * unit}" text-anchor="middle" font-size="${label}" fill="#efe8dc">Home</text>${ring}</g>
 ${rehome ? `<text id="rehome" x="${M.left + M.box / 2}" y="${-58 + 16 * unit}" text-anchor="middle" font-size="${11.5 * unit}" fill="var(--soft)" pointer-events="all" style="cursor:pointer">Set Home again</text>` : ''}
 ${rect(M.right - M.cap, -112, M.cap, 52, 3, 'body2')}
 <g transform="translate(${x},0)"><g transform="translate(0,${y})">${rect(-M.arm / 2, M.armY[0], M.arm, M.armY[1] - M.armY[0], 1.5, 'arm')}<path d="M-9 ${M.armY[0]}V${M.armY[1]}M9 ${M.armY[0]}V${M.armY[1]}" stroke="var(--arm2)" stroke-width="1"/></g>
 ${rect(-M.carriage / 2, M.carriageY[0] + 8, M.carriage, M.carriageY[1] - M.carriageY[0] - 8, 5, 'body')}${rect(-34, M.carriageY[0], 68, M.carriageY[1] - M.carriageY[0] - 12, 3, 'body2')}${screws([-41, -126], [41, -126], [-41, -33], [41, -33])}
 <g id="head" transform="translate(0,${y})" pointer-events="${grab ? 'all' : 'none'}"><rect x="${-grip / 2}" y="${-grip - 4}" width="${grip}" height="${grip + 36}" fill="transparent"/>
 ${rect(-17, -46, 34, 16, 1.5, 'arm2')}<rect x="-13" y="-34" width="26" height="12" rx="1.5" fill="#3c5fae"/>${rect(-24, -22, 48, 8, 1.5, 'arm')}${rect(-9, -14, 18, 24, 1.5, 'arm2')}${rect(-2.5, 10, 5, 14, 1, 'body')}${rect(-7, 22, 14, 9, 2, 'body')}
 <circle r="6" fill="${down ? color : 'var(--paper)'}" stroke="var(--body)" stroke-width="1.6"/><circle r="1.6" fill="${down ? '#fff' : 'var(--accent)'}"/></g></g></g>`;
}

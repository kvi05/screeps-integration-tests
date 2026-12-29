import { circle, line, poly, rect, text } from './primitives';

const finite = (...values) => values.every(Number.isFinite);

/**
 * Draw room-local Screeps visual commands on the world canvas.
 * @param {CanvasRenderingContext2D} ctx
 * @param {Object<string,Array>} visuals
 * @param {Object<string,{col:number,row:number}>} offsets
 */
export function drawRoomVisuals(ctx, visuals, offsets) {
    if (!visuals || typeof visuals !== 'object') return;
    for (const [room, commands] of Object.entries(visuals)) {
        const offset = offsets[room];
        if (!offset || !Array.isArray(commands)) continue;
        const ox = offset.col * 50 + 0.5;
        const oy = offset.row * 50 + 0.5;
        for (const command of commands) {
            if (!command || typeof command !== 'object') continue;
            const s = command.s && typeof command.s === 'object' ? command.s : {};
            switch (command.t) {
                case 'c':
                    if (
                        finite(command.x, command.y) &&
                        (s.radius === undefined || (finite(s.radius) && s.radius >= 0))
                    ) {
                        circle(ctx, ox + command.x, oy + command.y, { fill: '#ffffff', ...s });
                    }
                    break;
                case 'l':
                    if (finite(command.x1, command.y1, command.x2, command.y2)) {
                        line(ctx, ox + command.x1, oy + command.y1, ox + command.x2, oy + command.y2, {
                            ...s,
                            stroke: s.color,
                            strokeWidth: s.width,
                        });
                    }
                    break;
                case 'r':
                    if (finite(command.x, command.y, command.w, command.h)) {
                        rect(ctx, ox + command.x, oy + command.y, command.w, command.h, { fill: '#ffffff', ...s });
                    }
                    break;
                case 'p':
                    if (
                        Array.isArray(command.points) &&
                        command.points.length >= 3 &&
                        command.points.every((p) => Array.isArray(p) && finite(p[0], p[1]))
                    ) {
                        poly(
                            ctx,
                            command.points.map(([x, y]) => [ox + x, oy + y]),
                            { fill: '#ffffff', ...s },
                        );
                    }
                    break;
                case 't':
                    if (finite(command.x, command.y) && typeof command.text === 'string') {
                        const font = typeof s.font === 'string' ? parseFloat(s.font) : s.font;
                        text(ctx, command.text, ox + command.x, oy + command.y, {
                            ...s,
                            font: finite(font) && font > 0 ? font : 0.5,
                            fill: s.color ?? '#ffffff',
                        });
                    }
                    break;
            }
        }
    }
}

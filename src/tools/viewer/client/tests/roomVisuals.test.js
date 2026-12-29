import { describe, expect, it, vi } from 'vitest';
import { drawRoomVisuals } from '../src/canvas/roomVisuals';
import { drawFrame } from '../src/canvas/drawFrame';

function createContext() {
    return Object.fromEntries(
        [
            'save',
            'restore',
            'beginPath',
            'arc',
            'moveTo',
            'lineTo',
            'closePath',
            'fill',
            'stroke',
            'fillRect',
            'strokeRect',
            'fillText',
            'setLineDash',
            'drawImage',
        ].map((name) => [name, vi.fn()]),
    );
}

describe('RoomVisual rendering', () => {
    it('translates each primitive from room coordinates to world tile centers', () => {
        const ctx = createContext();
        drawRoomVisuals(
            ctx,
            {
                E1S1: [
                    { t: 'c', x: 2, y: 3, s: { radius: 0.4 } },
                    { t: 'l', x1: 1, y1: 2, x2: 3, y2: 4 },
                    { t: 'r', x: 1, y: 2, w: 3, h: 4 },
                    {
                        t: 'p',
                        points: [
                            [0, 0],
                            [1, 0],
                            [1, 1],
                        ],
                    },
                    { t: 't', text: 'hello', x: 2, y: 3 },
                ],
                unknown: [{ t: 'c', x: 1, y: 1 }],
            },
            { E1S1: { col: 2, row: 1 } },
        );
        expect(ctx.arc).toHaveBeenCalledWith(102.5, 53.5, 0.4, 0, Math.PI * 2);
        expect(ctx.moveTo).toHaveBeenCalledWith(101.5, 52.5);
        expect(ctx.lineTo).toHaveBeenCalledWith(103.5, 54.5);
        expect(ctx.fillRect).toHaveBeenCalledWith(101.5, 52.5, 3, 4);
        expect(ctx.moveTo).toHaveBeenCalledWith(100.5, 50.5);
        expect(ctx.fillText).toHaveBeenCalledWith('hello', 102.5, 53.5);
    });

    it('ignores malformed commands and respects the frame visibility option', () => {
        const ctx = createContext();
        const recording = {
            frames: [
                {
                    objects: [],
                    visuals: {
                        room: [
                            null,
                            { t: 'c', x: 1, y: 2, s: { radius: -1 } },
                            { t: 'p', points: [[0, 0], null, [1, 1]] },
                            { t: 'c', x: 1, y: 2 },
                        ],
                    },
                },
            ],
        };
        const opts = {
            sprites: {},
            layers: { terrain: {}, structure: {} },
            layout: { offsets: { room: { col: 0, row: 0 } }, width: 50, height: 50, pixelsPerRoom: 50 },
            showVisuals: false,
        };
        drawFrame(ctx, recording, 0, null, opts);
        expect(ctx.arc).not.toHaveBeenCalled();
        drawFrame(ctx, recording, 0, null, { ...opts, showVisuals: true });
        expect(ctx.arc).toHaveBeenCalledTimes(1);
        expect(ctx.arc).toHaveBeenCalledWith(1.5, 2.5, 0.15, 0, Math.PI * 2);
    });
});

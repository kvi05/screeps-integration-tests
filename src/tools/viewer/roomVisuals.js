'use strict';

/**
 * Reads RoomVisual commands from the completed game tick. An unreadable
 * visual is skipped so it cannot interrupt delivery of the room frame.
 * @param {import('../../lib/types').TickHookContext} context
 * @returns {Promise<Object<string, Object[]>|undefined>}
 */
async function collectRoomVisuals({ adapter, bots, roomStatus }) {
    const env = adapter.env;
    const botIds = Object.values(bots).map(({ id }) => id);
    if (!env?.keys?.ROOM_VISUAL || botIds.length === 0) return undefined;

    const gameTime = Number(await env.get(env.keys.GAMETIME));
    if (!Number.isInteger(gameTime) || gameTime < 1) return undefined;

    const visuals = {};
    for (const room of Object.keys(roomStatus)) {
        const layers = await Promise.all(
            botIds.map((id) => env.get(`${env.keys.ROOM_VISUAL}${id},${room},${gameTime - 1}`)),
        );
        const commands = [];
        for (const layer of layers) {
            if (typeof layer !== 'string') continue;
            for (const line of layer.split('\n')) {
                if (!line) continue;
                try {
                    const command = JSON.parse(line);
                    if (command?.t) commands.push(command);
                } catch {
                    // Skip malformed entries without discarding other bots' markers.
                }
            }
        }
        if (commands.length > 0) visuals[room] = commands;
    }
    return Object.keys(visuals).length > 0 ? visuals : undefined;
}

module.exports = { collectRoomVisuals };

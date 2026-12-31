/**
 * Alias re-export so modules importing room-state.js or world-state.js
 * share the unified Context Engine WorldState implementation.
 */
export { WorldState as RoomState, WorldState } from './world-state.js';

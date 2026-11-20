import type { Server, Socket } from 'socket.io';
import { hasPhoneField, maskPhonesDeep } from '../middleware/maskStaffPhones';

// P2-CX-3 (CD-85): realtime payloads sent to staff sockets have phone numbers
// masked with the same rule as the HTTP filter (maskStaffPhones.ts). One
// central point, no per-event code:
//
// - every staff socket joins STAFF_ROOM and, for every room it joins, a mirror
//   room `staff-view:<room>` (see installStaffMask);
// - emitToTargets sends the raw payload to the target rooms minus STAFF_ROOM,
//   and the masked copy to the mirror rooms. A room that mixes staff and
//   customers or riders therefore never leaks a full number to staff, and the
//   non-staff members get the payload unchanged;
// - a payload without a phone-named field takes the plain single emit;
// - direct `socket.emit` on a staff socket (acks) is masked too.
//
// Works across pods through the Redis adapter (rooms and `except` are both
// supported by it).

export const STAFF_ROOM = 'role:staff';
export const mirrorRoom = (room: string) => `staff-view:${room}`;

type Rooms = string | string[];
const asList = (rooms: Rooms) => (Array.isArray(rooms) ? rooms : [rooms]);

/** Call once per staff socket, before it joins any room. */
export const installStaffMask = (socket: Socket) => {
  const join = socket.join.bind(socket);
  const leave = socket.leave.bind(socket);
  socket.join = ((rooms: Rooms) => {
    const list = asList(rooms);
    return join([...list, ...list.map(mirrorRoom)]);
  }) as Socket['join'];
  socket.leave = ((room: string) => {
    void leave(mirrorRoom(room));
    return leave(room);
  }) as Socket['leave'];

  const emit = socket.emit.bind(socket) as (...args: unknown[]) => boolean;
  socket.emit = ((event: string, ...args: unknown[]) =>
    emit(event, ...args.map((a) => maskPhonesDeep(a)))) as Socket['emit'];

  join(STAFF_ROOM);
};

/** The one emit path to rooms: raw to everyone but staff, masked to staff. */
export const emitToTargets = (
  io: Server,
  rooms: Rooms,
  event: string,
  payload: Record<string, unknown>,
) => {
  const targets = asList(rooms);
  if (!hasPhoneField(payload)) {
    io.to(targets).emit(event, payload);
    return;
  }
  io.to(targets).except(STAFF_ROOM).emit(event, payload);
  io.to(targets.map(mirrorRoom)).emit(event, maskPhonesDeep(payload));
};

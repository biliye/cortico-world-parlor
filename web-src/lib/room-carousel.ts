/** Only rotate server-visible rooms with more than ten seated people. */
import type { RoomCard } from '../api/types.ts';

export interface CarouselModel {
  rooms: RoomCard[];
  index: number;
  current: RoomCard | null;
  paused: boolean;
}

export interface Carousel {
  snapshot(): CarouselModel;
  setRooms(rooms: RoomCard[]): void;
  setActive(value: boolean): void;
  setBlocked(value: boolean): void;
  setPaused(value: boolean): void;
  select(index: number): void;
  move(delta: number): void;
  dispose(): void;
}

export function createRoomCarousel(
  onChange: (model: CarouselModel) => void,
  options: { interval?: number; paused?: boolean } = {},
): Carousel {
  const interval = options.interval ?? 6000;
  let paused = options.paused ?? false;
  let rooms: RoomCard[] = [];
  let index = 0;
  let active = false;
  let blocked = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const snapshot = (): CarouselModel => ({
    rooms,
    index,
    current: rooms[index] ?? null,
    paused,
  });

  const stop = (): void => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };

  const schedule = (): void => {
    if (!active || blocked || paused || rooms.length < 2) {
      stop();
      return;
    }
    if (timer !== null) return;
    timer = setTimeout(() => {
      timer = null;
      index = (index + 1) % rooms.length;
      onChange(snapshot());
      schedule();
    }, interval);
  };

  return {
    snapshot,
    setRooms(input: RoomCard[]): void {
      const previous = rooms[index]?.id;
      rooms = input.filter(
        (room) => !room.archived && typeof room.id === 'string' && Number.isFinite(room.seats) && (room.seats ?? 0) > 10,
      );
      index = Math.max(0, rooms.findIndex((room) => room.id === previous));
      onChange(snapshot());
      schedule();
    },
    setActive(value: boolean): void {
      active = Boolean(value);
      schedule();
    },
    setBlocked(value: boolean): void {
      blocked = Boolean(value);
      schedule();
    },
    setPaused(value: boolean): void {
      paused = Boolean(value);
      onChange(snapshot());
      schedule();
    },
    select(next: number): void {
      if (!Number.isInteger(next) || next < 0 || next >= rooms.length) return;
      index = next;
      stop();
      onChange(snapshot());
      schedule();
    },
    move(delta: number): void {
      if (rooms.length) this.select((index + delta + rooms.length) % rooms.length);
    },
    dispose(): void {
      active = false;
      stop();
    },
  };
}

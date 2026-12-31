// Types for js/core/campusFeeds.generated.js — the section snapshot each
// snapshot-fed campus reads. Hand-written twin of the generated module, same
// convention as catalog.d.ts; scripts/generate_campus_feed.mjs writes the
// fields listed here.

export interface CampusFeedSnapshot {
  /** Relative to the site root, e.g. "feeds/nsu-271.json". */
  url: string;
  /** A hash of the file's contents: part of its cache key and its fetch URL. */
  revision: string;
  /** ISO date the snapshot was true on. Nothing in it is live. */
  capturedOn: string;
  /** Whether it holds enough of the timetable to say which rooms are free. */
  freeRooms: boolean;
  term: string;
  semesterSessionId: number;
  source: string;
  /** The only programs whose sections it has, or null for the whole campus. */
  programs: string[] | null;
  sectionCount: number;
  courseCount: number;
  untimedCount: number;
  /** Null, like `classEndDate`, when the term's calendar is not in the database yet. */
  classStartDate: string | null;
  /** The calendar's last day of classes, or the eve of finals where it names none (DIU). */
  classEndDate: string | null;
  /** Holidays and "No Classes" days inside the term, in date order. */
  noClassDays: { date: string; event: string }[];
  /** Each day pattern's last class day, where the campus ends them separately. */
  lastClassDays: { date: string; days: string[] }[];
  /** The final exam window, or null when the calendar names none. */
  examStartDate: string | null;
  examEndDate: string | null;
}

/** campus id → its snapshot. Only campuses fed from a snapshot have an entry. */
export const CAMPUS_FEED_SNAPSHOTS: { nsu: CampusFeedSnapshot; diu: CampusFeedSnapshot } & Record<
  string,
  CampusFeedSnapshot | undefined
>;

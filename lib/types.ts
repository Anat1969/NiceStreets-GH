import type { QuestionKey, StatusKey, TypologyKey } from "./city";

export interface Quarter {
  id: string;
  name: string;
  polygon: [number, number][];
  center: [number, number];
  schematic: boolean;
  /**
   * מאיפה הגיע המיקום. "approx" הוא מיקום משוער שנקבע ביד כדי שהרובע
   * יופיע במפה, והמפה מסמנת אותו ככזה. null = טרם מוקם.
   */
  centerSource: "osm" | "streets" | "approx" | "municipal" | "staff" | null;
}

export interface Street {
  id: string;
  name: string;
  /** Registry code from the national street list; the street's real identity. */
  code: string | null;
  /**
   * Assigned by staff. The national registry carries no quarter, so this is
   * null until someone who knows the city sets it — never guessed.
   */
  quarterId: string | null;
  /** Set by staff, not by residents. Null means not classified yet. */
  typology: TypologyKey | null;
  line: [number, number][] | null;
  /**
   * מרכז הרחוב על המפה, [lon, lat]. מגיע מ-OpenStreetMap לפי שם הרחוב
   * והעיר, ולכן `centerSource` שומר מאיפה — כדי שלא ייראה כמו שכבת GIS
   * עירונית כשאינו כזה.
   */
  center: [number, number] | null;
  centerSource: "osm" | "approx" | "municipal" | "staff" | null;
  gis: {
    rowWidthM?: number;
    heightToWidth?: number;
    canopyPct?: number;
    intersectionDistanceM?: number;
    /**
     * חתך שהצוות אישר ממסך הרחוב: רוחב מקיר לקיר שנמדד מ-OpenStreetMap, וקומות
     * שהצוות ספר. נפרד מ-heightToWidth, שהוא ערך ה-GIS העירוני ואינו נדרס.
     */
    section?: StreetSectionRecord;
  } | null;
  verified: boolean;
  createdAt: string;
}

/**
 * מדרכות מהסקר העירוני (08.2021), מהמאגר המרכזי של אשדוד (gis_street_sidewalk).
 * הסקר כיסה רק חלק מהעיר. רחוב מחוצה לו מקבל status "not_surveyed" וסיבה במילים, לא אפס.
 */
export interface StreetSidewalk {
  status: "measured" | "partial" | "not_surveyed";
  coverage: number | null;
  /** רוחב המדרכות של שני הצדדים יחד, במטרים. */
  widthM: number | null;
  rowM: number | null;
  /** חלק המדרכה מזכות הדרך, 0 עד 1. */
  share: number | null;
  reason: string | null;
  source: string | null;
}

export interface StreetSectionRecord {
  facadeWidthM: number;
  floorsA: number;
  floorsB: number;
  /** גובה חלקי רוחב, כמו heightToWidth. */
  heightToWidth: number;
  measuredAt: string;
}

export type Scores = Record<QuestionKey, number>;

export interface Vote {
  id: string;
  streetId: string;
  quarterId: string | null;
  typology: TypologyKey | null;
  /** A resident's opinion that the street is of a different kind. */
  typologySuggestion: TypologyKey | null;
  scores: Scores;
  reason: string;
  photoId: string | null;
  userId: string;
  createdAt: string;
  updatedAt: string;
  isDemo: boolean;
}

export type PhotoStatus = "pending" | "approved" | "rejected";

/**
 * Where a photo came from, which decides who may see it.
 * resident — uploaded with a vote, public only once approved.
 * example  — uploaded by the admin, public at once, and part of the example
 *            library on the Examples screen.
 * test     — staff-only at all times, and removed with the demo data.
 */
export type PhotoSource = "resident" | "example" | "test";

export interface Photo {
  id: string;
  voteId: string;
  streetId: string;
  storagePath: string;
  status: PhotoStatus;
  source: PhotoSource;
  createdAt: string;
  isDemo: boolean;
}

/**
 * The single rule for whether the public may see a photo. A "test" upload is
 * stored as approved so it behaves normally for staff, so status alone is not
 * enough — every public surface has to ask this, not the status field.
 */
export function isPublicPhoto(photo: Pick<Photo, "status" | "source">): boolean {
  return photo.status === "approved" && photo.source !== "test";
}

/**
 * שני המסלולים שבהם תמונה היא חובה.
 *
 * "issue" — דיווח לעירייה על משהו שקרה ברחוב: מדרכה שבורה, עץ שנכרת,
 * מקום שאי אפשר לעבור בו. התמונה כאן היא הדיווח עצמו.
 * "street_suggestion" — תושב מציע רחוב שאינו ברשימת הרחובות הרשמית.
 * התמונה היא מה שמאפשר לצוות לזהות על איזה מקום מדובר.
 *
 * דיווח אינו קול, אינו נספר בציון ואינו מתפרסם. התמונה שלו היא ראיה
 * לצוות, ולכן אינה עוברת בתור אישור התמונות הציבוריות.
 */
export type ReportKind = "issue" | "street_suggestion";

export interface Report {
  id: string;
  kind: ReportKind;
  /** לדיווח: הרחוב שהדיווח עליו. להצעה: null, הרחוב עוד אינו קיים. */
  streetId: string | null;
  /** להצעה: השם שהתושב כתב. לדיווח: שם הרחוב, כפי שהיה בזמן הדיווח. */
  streetName: string;
  /** להצעה: הרובע שהתושב בחר. */
  quarterId: string | null;
  body: string;
  userId: string;
  /** הצוות סימן שטופל. אין כאן "נדחה": דיווח שנקרא וטופל הוא דיווח שנגמר. */
  handled: boolean;
  createdAt: string;
}

export interface StreetStatus {
  streetId: string;
  status: StatusKey;
  publicNote: string;
  updatedBy: string;
  updatedAt: string;
}

export interface StreetStats {
  street: Street;
  quarterName: string;
  votes: number;
  /**
   * כמה מתוך `votes` הם נתוני הדגמה.
   *
   * קודם לכן הדגל `isDemo` היה קיים על הקול ולא נספר בשום מקום, וכך
   * 115 קולות הדגמה הוצגו במסכים הציבוריים כדעת תושבים. מספר שמוצג
   * לציבור חייב לדעת לומר כמה ממנו אמיתי.
   */
  demoVotes: number;
  avgScore: number | null;
  perQuestion: Record<QuestionKey, number | null>;
  /** Approved photos, the ones the public sees. */
  photos: number;
  /** Uploaded but not yet moderated. */
  photosPending: number;
  /**
   * הפנים של הרחוב בכל המסכים: התמונה שצורפה לקול האחרון (מאושרת וציבורית),
   * ובלעדיה התמונה המאושרת החדשה ביותר. הסדר נקבע ב-buildStreetStats.
   */
  latestPhotoId: string | null;
  status: StreetStatus | null;
}

export interface QuarterStats {
  quarter: Quarter;
  votes: number;
  avgScore: number | null;
  streets: number;
}

export interface Totals {
  votes: number;
  /** כמה מתוך `votes` הם נתוני הדגמה. ראו StreetStats.demoVotes. */
  demoVotes: number;
  /** רחובות שקיבלו לפחות קול אחד. */
  streets: number;
  /**
   * כל הרחובות שיש להם שורה במסד — גם כאלה שעדיין לא דורגו.
   *
   * זה המספר שהבדיקה האוטומטית עובדת עליו. בלעדיו "3 רחובות" במסך
   * הבית ו-12 במסך הבדיקה נראים כמו סתירה, והם שני דברים שונים.
   */
  streetsKnown: number;
  photos: number;
  /** כמה קולות שונים התמונות המאושרות הגיעו איתם. ראו buildTotals. */
  photoVotes: number;
  photosPending: number;
  /** Votes whose street is missing from the street list; should always be 0. */
  orphanVotes: number;
  byStatus: Record<StatusKey, number>;
}

export interface VoteInput {
  streetId: string;
  scores: Scores;
  reason: string;
  userId: string;
  typologySuggestion?: TypologyKey | null;
  photo?: { dataUrl: string } | null;
}

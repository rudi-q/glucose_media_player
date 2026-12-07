// "What's new" screen: shown once, in the library, the first time a new feature version
// (major or minor, not a patch) opens on a machine that had an older Glucose. It lists
// every feature version since the one last seen there, newest first, so someone who
// skipped a release still hears about it. Fresh installs see onboarding instead.
// Each version's summary and highlights are written here, not read from
// RELEASE_NOTES.md: those notes change with every patch release.

export const LAST_SEEN_VERSION_KEY = "glucose_last_seen_version";

// What a highlight's button does; handled by the layout.
export type WhatsNewAction = "live" | "translation" | "smart" | "features";

export interface WhatsNewHighlight {
  icon: "captions" | "languages" | "scan-face" | "activity" | "mouse-pointer" | "sparkles";
  title: string;
  text: string;
  // A button for the highlight, for features with a setting to open or turn on. Features
  // used from the player have none: the text says where to find them.
  action?: WhatsNewAction;
  actionLabel?: string;
}

export interface WhatsNewRelease {
  // "major.minor".
  version: string;
  // One sentence about the release.
  summary: string;
  highlights: WhatsNewHighlight[];
}

// Newest first. A feature version without an entry adds nothing to the screen.
const RELEASES: WhatsNewRelease[] = [
  {
    version: "4.1",
    summary:
      "Glucose 4.1 shows two subtitles at once: live subtitles with a subtitle file, two languages together, or a translation with its original.",
    highlights: [
      {
        icon: "captions",
        title: "Two subtitles at once",
        text: "Show a second, smaller line under the first: live subtitles with a subtitle file, two languages, or a translation with its original. Pick both lines in the subtitles menu.",
      },
      {
        icon: "mouse-pointer",
        title: "Fix a line where you see it",
        text: "Rest the mouse on a subtitle line to swap it, shift its timing or turn it off.",
      },
      {
        icon: "languages",
        title: "Subtitles named by language",
        text: "Subtitle tracks and files show their language, read from the track or the file name.",
      },
      {
        icon: "sparkles",
        title: "Keep watching while subtitles generate",
        text: "Generating subtitles for a whole video no longer covers the player. Progress and Cancel are in the subtitles menu.",
      },
    ],
  },
  {
    version: "4.0",
    summary:
      "Glucose 4 understands what is being said: live subtitles as you watch, translated on your own PC, placed where they don't cover faces or on-screen text.",
    highlights: [
      {
        icon: "captions",
        title: "Live subtitles",
        text: "Subtitles appear as you watch, for videos that have none. Generated on your PC, nothing is uploaded.",
        action: "live",
        actionLabel: "Open settings",
      },
      {
        icon: "languages",
        title: "Live translation",
        text: "Translate live subtitles between English and German, French, Spanish, Italian, Dutch, Russian or Turkish.",
        action: "translation",
        actionLabel: "Get a language",
      },
      {
        icon: "scan-face",
        title: "Smart subtitle position",
        text: "Subtitles move out of the way of faces and on-screen text, then come back down.",
        action: "smart",
        actionLabel: "Turn on Smart",
      },
      {
        icon: "activity",
        title: "Features that fit your PC",
        text: "Glucose checks your PC and tells you which of these will run well on it.",
        action: "features",
        actionLabel: "Check my PC",
      },
    ],
  },
];

// When the last version seen on this machine is not known (an update from a Glucose that
// did not record it), only this many of the newest feature versions are shown.
const UNKNOWN_START_LIMIT = 2;

// The format of the stored version: package.json's semver, e.g. "4.1.2" or "4.2.0-beta.1".
// Checked whole, so "4.1.invalid" is not read as 4.1.
const APP_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

// "4" for 4.0, "4.1" for 4.1, "4.10" for 4.10: a feature version as the screen names it.
export function versionLabel(featureVersion: string): string {
  const [major, minor] = featureVersion.split(".");
  return minor === "0" ? major : featureVersion;
}

// "4.0" from "4.0.2".
function featureVersion(version: string): string {
  return version.split(".").slice(0, 2).join(".");
}

// NaN when either side is not a version: `NaN || x` would otherwise fall through to the
// minor numbers and call a stored "abc" equal to 4.0.
function compareFeatureVersions(a: string, b: string): number {
  const [aMajor, aMinor = 0] = a.split(".").map(Number);
  const [bMajor, bMinor = 0] = b.split(".").map(Number);
  if ([aMajor, aMinor, bMajor, bMinor].some(Number.isNaN)) return NaN;
  return aMajor - bMajor || aMinor - bMinor;
}

// The feature versions to show when `current` opens, newest first: those after the
// version last seen on this machine, up to `current`. Empty when the screen should not
// show. `existingUser` tells an update from an older Glucose (which never stored a
// version) apart from a fresh install.
export function whatsNewReleases(
  current: string,
  lastSeen: string | null,
  existingUser: boolean,
): WhatsNewRelease[] {
  return selectReleases(RELEASES, current, lastSeen, existingUser);
}

// whatsNewReleases over any list of releases, for tests.
export function selectReleases(
  releases: WhatsNewRelease[],
  current: string,
  lastSeen: string | null,
  existingUser: boolean,
): WhatsNewRelease[] {
  // Sorted here rather than trusting the order the list is written in, so a new entry
  // added in the wrong place cannot change what "newest" means.
  const upToCurrent = releases.filter(
    (r) => compareFeatureVersions(r.version, featureVersion(current)) <= 0,
  ).sort((a, b) => compareFeatureVersions(b.version, a.version));
  if (lastSeen === null && !existingUser) return [];
  // Not known, or a stored value not in the format the app writes: the newest few.
  // Closing the screen stores the right version.
  if (lastSeen === null || !APP_VERSION.test(lastSeen)) {
    return upToCurrent.slice(0, UNKNOWN_START_LIMIT);
  }
  const last = featureVersion(lastSeen);
  return upToCurrent.filter((r) => compareFeatureVersions(r.version, last) > 0);
}

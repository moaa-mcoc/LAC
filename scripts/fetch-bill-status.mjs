// scripts/fetch-bill-status.mjs
//
// Fetches current status for the Michigan bills tracked by the LAC
// (see BILL_NUMBERS below) from the LegiScan API and writes the
// result to bills.json at the repo root, which the site fetches
// client-side to render status badges and the tracker section.
//
// Requires env var LEGISCAN_API_KEY (set as a GitHub Actions secret).
//
// Session selection:
//   LegiScan getSessionList returns sessions newest-first and may list a
//   future Regular Session before it convenes. Active-session detection
//   therefore requires year_start <= currentYear && year_end >= currentYear.
//   Optional pin (config or env) keeps closeout on a specific session:
//     lac-config.json  legiscan.session_year_start / session_year_end / session_id
//     LEGISCAN_SESSION_ID
//     LEGISCAN_SESSION_YEAR_START / LEGISCAN_SESSION_YEAR_END
//
// LegiScan API docs: https://legiscan.com/gaits/documentation/legiscan

import fs from "fs/promises";
import path from "path";
import { fileURLToPath, pathToFileURL } from "url";

const STATE = "MI";
const BILL_NUMBERS = [
  "HB5262", "HB5278", "HB5279", "HB5280",   // NOAA/USPHS veteran recognition (House Gov Ops)
  "HB5456", "HB5457",                       // Hyperbaric oxygen therapy pilot (Senate Health Policy)
  "HB4591", "HB4509", "HB4935",             // Occupational licensure compacts (Senate Health Policy)
  "SB1213",                                 // Paid family leave incl. military exigency leave (Senate Housing & Human Services)
];

const BASE_URL = "https://api.legiscan.com/";
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, "..");

export function normalizeBillNumber(billNumber) {
  return String(billNumber || "").replace(/[^A-Za-z0-9]/g, "").toUpperCase();
}

function toInt(value) {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function isSpecialSession(session) {
  return Boolean(toInt(session?.special));
}

function isRegularSession(session) {
  if (!session || !session.session_id) return false;
  if (isSpecialSession(session)) return false;
  if (session.session_tag && session.session_tag !== "Regular Session") return false;
  return true;
}

function sessionYear(session, field) {
  return toInt(session?.[field]);
}

function matchesYearPin(session, yearStart, yearEnd) {
  if (yearStart != null && sessionYear(session, "year_start") !== yearStart) return false;
  if (yearEnd != null && sessionYear(session, "year_end") !== yearEnd) return false;
  return true;
}

function compareSessionsNewestFirst(a, b) {
  const endDiff = (sessionYear(b, "year_end") ?? 0) - (sessionYear(a, "year_end") ?? 0);
  if (endDiff) return endDiff;
  return (sessionYear(b, "year_start") ?? 0) - (sessionYear(a, "year_start") ?? 0);
}

function preferActiveSession(sessions) {
  return [...sessions].sort((a, b) => {
    const prefileDiff = (toInt(a.prefile) ?? 0) - (toInt(b.prefile) ?? 0);
    if (prefileDiff) return prefileDiff;
    const priorDiff = (toInt(a.prior) ?? 0) - (toInt(b.prior) ?? 0);
    if (priorDiff) return priorDiff;
    const sineDiff = (toInt(a.sine_die) ?? 0) - (toInt(b.sine_die) ?? 0);
    if (sineDiff) return sineDiff;
    return compareSessionsNewestFirst(a, b);
  })[0];
}

/**
 * Choose the LegiScan session used to resolve tracked bill numbers.
 *
 * Preference order:
 *   1. Explicit session_id pin
 *   2. Explicit year_start / year_end pin
 *   3. Regular session whose [year_start, year_end] contains currentYear
 *   4. Most recent regular session that has already started
 */
export function selectSession(sessions, options = {}) {
  const list = Array.isArray(sessions) ? sessions.filter(Boolean) : [];
  if (!list.length) {
    throw new Error("No sessions returned by LegiScan");
  }

  const sessionId = toInt(options.sessionId);
  if (sessionId != null) {
    const pinned = list.find((s) => toInt(s.session_id) === sessionId);
    if (!pinned) {
      throw new Error(`Pinned LegiScan session_id ${sessionId} was not found`);
    }
    return pinned;
  }

  const yearStart = toInt(options.yearStart);
  const yearEnd = toInt(options.yearEnd);
  const currentYear = toInt(options.currentYear) ?? new Date().getFullYear();
  const regular = list.filter(isRegularSession);
  const pool = regular.length ? regular : list.filter((s) => s.session_id);

  if (yearStart != null || yearEnd != null) {
    const pinnedYears = pool.filter((s) => matchesYearPin(s, yearStart, yearEnd));
    if (!pinnedYears.length) {
      throw new Error(
        `No LegiScan session matched pinned years` +
          `${yearStart != null ? ` start=${yearStart}` : ""}` +
          `${yearEnd != null ? ` end=${yearEnd}` : ""}`
      );
    }
    return preferActiveSession(pinnedYears);
  }

  const active = pool.filter((s) => {
    const start = sessionYear(s, "year_start");
    const end = sessionYear(s, "year_end");
    return start != null && end != null && start <= currentYear && end >= currentYear;
  });
  if (active.length) {
    return preferActiveSession(active);
  }

  const started = pool
    .filter((s) => {
      const start = sessionYear(s, "year_start");
      return start != null && start <= currentYear;
    })
    .sort(compareSessionsNewestFirst);
  if (started.length) {
    return started[0];
  }

  const newest = [...pool].sort(compareSessionsNewestFirst);
  if (newest.length) {
    return newest[0];
  }

  throw new Error("No usable LegiScan session found");
}

export function resolveSessionOptions({ env = process.env, config = {} } = {}) {
  const legiscan = config?.legiscan && typeof config.legiscan === "object" ? config.legiscan : {};
  return {
    sessionId: env.LEGISCAN_SESSION_ID || legiscan.session_id || null,
    yearStart: env.LEGISCAN_SESSION_YEAR_START || legiscan.session_year_start || null,
    yearEnd: env.LEGISCAN_SESSION_YEAR_END || legiscan.session_year_end || null,
  };
}

export function buildBillIdMapFromMasterList(masterList, billNumbers) {
  const map = {};
  const entries = Array.isArray(masterList)
    ? masterList
    : Object.entries(masterList || {})
        .filter(([key]) => key !== "session")
        .map(([, entry]) => entry);

  for (const entry of entries) {
    if (!entry || !entry.number || entry.bill_id == null) continue;
    map[normalizeBillNumber(entry.number)] = entry.bill_id;
  }

  const result = {};
  for (const billNumber of billNumbers) {
    result[billNumber] = map[normalizeBillNumber(billNumber)] || null;
  }
  return result;
}

async function loadConfig() {
  try {
    const raw = await fs.readFile(path.join(REPO_ROOT, "lac-config.json"), "utf8");
    return JSON.parse(raw);
  } catch (err) {
    console.warn(`Could not read lac-config.json (${err.message}); using automatic session detection.`);
    return {};
  }
}

async function legiscanGet(op, params, apiKey) {
  const url = new URL(BASE_URL);
  url.searchParams.set("key", apiKey);
  url.searchParams.set("op", op);
  for (const [k, v] of Object.entries(params)) {
    url.searchParams.set(k, v);
  }
  const res = await fetch(url.toString());
  if (!res.ok) {
    throw new Error(`LegiScan API error for op=${op}: ${res.status} ${res.statusText}`);
  }
  const data = await res.json();
  if (data.status !== "OK") {
    throw new Error(`LegiScan API returned non-OK status for op=${op}: ${JSON.stringify(data)}`);
  }
  return data;
}

async function buildBillIdMap(state, billNumbers, apiKey, sessionOptions) {
  const sessionData = await legiscanGet("getSessionList", { state }, apiKey);
  const sessions = sessionData.sessions || [];
  const session = selectSession(sessions, {
    ...sessionOptions,
    currentYear: new Date().getFullYear(),
  });

  console.log(
    `Using session: ${session.session_name} (id ${session.session_id}, ${session.year_start}-${session.year_end})`
  );

  const masterData = await legiscanGet("getMasterListRaw", { id: session.session_id }, apiKey);
  const masterList = masterData.masterlist || {};
  return buildBillIdMapFromMasterList(masterList, billNumbers);
}

async function fetchBillDetail(billId, apiKey) {
  const data = await legiscanGet("getBill", { id: billId }, apiKey);
  return data.bill;
}

// LegiScan progress/status codes -> human-readable labels
const STATUS_LABELS = {
  0: "Pending",
  1: "Introduced",
  2: "Engrossed",
  3: "Enrolled",
  4: "Passed",
  5: "Vetoed",
  6: "Failed / Dead",
};

function simplifyBill(bill) {
  const history = bill.history || [];
  const lastAction = history.length ? history[history.length - 1] : null;

  return {
    bill_number: bill.bill_number,
    title: bill.title,
    description: bill.description,
    status: bill.status,
    status_label: STATUS_LABELS[bill.status] || "Unknown",
    last_action_date: lastAction ? lastAction.date : null,
    last_action: lastAction ? lastAction.action : null,
    committee: bill.committee ? bill.committee.name : null,
    state_link: bill.state_link,
    legiscan_url: bill.url,
    updated: new Date().toISOString(),
  };
}

export async function main() {
  const apiKey = process.env.LEGISCAN_API_KEY;
  if (!apiKey) {
    console.error("Missing LEGISCAN_API_KEY environment variable.");
    process.exit(1);
  }

  const config = await loadConfig();
  const sessionOptions = resolveSessionOptions({ env: process.env, config });
  const results = [];

  console.log(`Resolving bill IDs for ${STATE}: ${BILL_NUMBERS.join(", ")}`);
  const billIdMap = await buildBillIdMap(STATE, BILL_NUMBERS, apiKey, sessionOptions);

  const resolvedCount = BILL_NUMBERS.filter((billNumber) => billIdMap[billNumber]).length;
  if (resolvedCount === 0) {
    throw new Error(
      "None of the tracked bills were found in the selected LegiScan session; leaving bills.json unchanged."
    );
  }

  for (const billNumber of BILL_NUMBERS) {
    try {
      const billId = billIdMap[billNumber];
      if (!billId) {
        console.warn(`Could not resolve bill_id for ${billNumber}`);
        results.push({
          bill_number: billNumber,
          status_label: "Not found",
          updated: new Date().toISOString(),
        });
        continue;
      }

      console.log(`Fetching detail for ${billNumber} (id ${billId})...`);
      const bill = await fetchBillDetail(billId, apiKey);
      results.push(simplifyBill(bill));

      // Be polite to the API
      await new Promise((r) => setTimeout(r, 500));
    } catch (err) {
      console.error(`Error fetching ${billNumber}:`, err.message);
      results.push({
        bill_number: billNumber,
        status_label: "Error",
        error: err.message,
        updated: new Date().toISOString(),
      });
    }
  }

  const output = {
    generated: new Date().toISOString(),
    state: STATE,
    bills: results,
  };

  await fs.writeFile(path.join(REPO_ROOT, "bills.json"), JSON.stringify(output, null, 2));
  console.log("Wrote bills.json");
}

const isDirectRun = process.argv[1]
  && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectRun) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

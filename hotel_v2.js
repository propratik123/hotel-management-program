const fs = require("fs");
const readline = require("readline");

const BASE = process.env.HOTEL_BASE || "https://ai-interview.azzurrohotels.com/api/hotel/v1";
const KEY = process.env.HOTEL_KEY;
const GAP_MS = Number(process.env.GAP_MS || 250);
const GEMINI_MODEL = process.env.AI_MODEL || "gemini-2.5-flash";
const AI = process.env.GEMINI_API_KEY
  ? {
      provider: "gemini",
      key: process.env.GEMINI_API_KEY,
      model: GEMINI_MODEL,
      url: process.env.AI_URL || `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`,
    }
  : {
      provider: "claude",
      key: process.env.AI_API_KEY || process.env.ANTHROPIC_API_KEY,
      model: process.env.AI_MODEL || "claude-sonnet-4-6",
      url: process.env.AI_URL || "https://api.anthropic.com/v1/messages",
    };
if (!KEY) { console.error("Set HOTEL_KEY first"); process.exit(1); }

const RANK = { single: 1, double: 2, family: 3 };
const TOPICS = new Set(["room_problem", "noise", "late_arrival", "early_checkin", "refund", "lost_property", "safety", "question"]);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const typeOf = (n) => { const d = n % 10; return d <= 2 ? "single" : d <= 4 ? "double" : "family"; };
const floorOf = (n) => Math.floor(n / 100);
const list = (r, key) => (Array.isArray(r) ? r : (r && r[key]) || []);
const toMin = (s) => { const m = /(\d{1,2}):(\d{2})/.exec(String(s || "")); return m ? Number(m[1]) * 60 + Number(m[2]) : null; };
const hhmm = (m) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;

let now = 360, dayOver = false, lastCall = 0;

function log(...parts) {
  const line = `[${hhmm(now)}] ${parts.join(" ")}`;
  console.log(line);
  try { fs.appendFileSync("run.log", line + "\n"); } catch (e) {}
}

async function api(method, path, body) {
  for (let i = 0; i < 4 && !dayOver; i++) {
    await sleep(Math.max(0, GAP_MS - (Date.now() - lastCall)));
    lastCall = Date.now();
    try {
      const res = await fetch(BASE + path, {
        method,
        headers: { Authorization: `Bearer ${KEY}`, "Content-Type": "application/json" },
        body: body ? JSON.stringify(body) : undefined,
      });
      if (res.status === 410) { dayOver = true; return null; }
      if (res.status === 429 || res.status >= 500) { await sleep(1000 * (i + 1)); continue; }
      const data = await res.json().catch(() => null);
      if (res.status >= 400) {
        log(`! ${method} ${path} ${body ? JSON.stringify(body) : ""} -> ${res.status} ${JSON.stringify(data)}`.slice(0, 240));
        return null;
      }
      if (data && toMin(data.hotel_time) !== null) now = toMin(data.hotel_time);
      return data || {};
    } catch (e) { log("network error:", e.message); await sleep(1000); }
  }
  return null;
}

async function callAI(system, user) {
  if (!AI.key) return null;
  try {
    if (AI.provider === "gemini") {
      const res = await fetch(AI.url, {
        method: "POST",
        signal: AbortSignal.timeout(8000),
        headers: { "x-goog-api-key": AI.key, "content-type": "application/json" },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: system }] },
          contents: [{ role: "user", parts: [{ text: user }] }],
          generationConfig: { maxOutputTokens: 500 },
        }),
      });
      const data = await res.json();
      return data.candidates[0].content.parts[0].text;
    }
    const res = await fetch(AI.url, {
      method: "POST",
      signal: AbortSignal.timeout(8000),
      headers: { "x-api-key": AI.key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({ model: AI.model, max_tokens: 500, system, messages: [{ role: "user", content: user }] }),
    });
    const data = await res.json();
    return data.content[0].text;
  } catch (e) { log("ai error:", e.message); return null; }
}

async function askAI(system, user) {
  const text = await callAI(system, user);
  if (!text) return null;
  try { return JSON.parse(text.match(/\{[\s\S]*\}/)[0]); } catch (e) { return null; }
}

const rooms = {}, bookings = {}, base = {}, patch = {}, prefs = {}, aiPending = {};
const dirtyAt = {}, arrivedAt = {}, blocks = {}, lastWaitLog = {}, warned = new Set();
const arrived = new Set(), assigned = new Set(), seenEvents = new Set(), replied = new Set();
const cleanBusy = new Set(), repairBusy = new Set();
const pending = [], repairQueue = [];
let cursor = 0, bookingsAt = 0, statusAt = 0, forcedRefreshAt = 0;

function mergeBooking(id, data, fromReport) {
  const store = fromReport ? base : patch;
  const oldComment = (bookings[id] || {}).comment;
  store[id] = { ...store[id], ...data };
  bookings[id] = { ...base[id], ...patch[id], booking_id: id };
  if (!fromReport || oldComment !== bookings[id].comment) delete prefs[id];
}

async function refreshRooms() {
  const res = await api("GET", "/rooms");
  if (!res) return;
  for (const x of list(res, "rooms")) {
    const n = Number(x.room);
    rooms[n] = { ...x, room: n };
    if (x.clean) { delete dirtyAt[n]; cleanBusy.delete(n); }
    else if (!(n in dirtyAt)) dirtyAt[n] = now;
  }
}

async function refreshBookings() {
  bookingsAt = Date.now();
  const res = await api("GET", "/bookings");
  if (!res) return;
  for (const b of list(res, "bookings")) if (b.booking_id) mergeBooking(b.booking_id, b, true);
}

const bookingOf = (occ) => {
  if (!occ) return null;
  if (bookings[occ]) return bookings[occ];
  return Object.values(bookings).find((b) => b.guest === occ) || null;
};
const arrivalMin = (b) => toMin(b.arrival_time);
const checkoutMin = (b) => toMin(b.checkout_due);
const isReady = (r) => !!r && !r.occupied_by && r.clean && !r.cleaner_inside;
const blockedAt = (n, t) => !!blocks[n] && blocks[n].until > t;
const bookedRank = (b) => RANK[String(b.room_type || "").toLowerCase()] || 1;

function isUpcoming(b) {
  const a = arrivalMin(b);
  if (a === null || arrived.has(b.booking_id) || assigned.has(b.booking_id)) return false;
  if (/cancel|checked|in.?house|staying|depart|no.?show|left|arrived/i.test(b.status || "")) return false;
  return a + 30 >= now;
}

const COMMENT_PROMPT = `You read a hotel booking comment and output ONLY JSON:
{"min_type": null|"single"|"double"|"family", "upsize": bool, "step_free": bool,
 "floor": null|"low"|"high"|<int>, "quiet": bool, "avoid_rooms": [ints], "prefer_rooms": [ints]}
upsize=true when the guest needs a bigger room/bed than booked (extra person joining, bigger bed...).
Only set fields the comment clearly asks for. Rooms: 20 on floors 1-4, rooms ending 1-2 single, 3-4 double, 5 family.`;

function ruleFlags(comment) {
  const t = comment.toLowerCase(), p = {};
  if (/wheelchair|step.?free|stairs|mobility|walking (stick|frame)|crutch|ground floor|disab/.test(t)) p.step_free = true;
  if (/high(er)? floor|top floor|upper floor|upstairs/.test(t)) p.floor = "high";
  else if (/low(er)? floor|ground floor|first floor|downstairs/.test(t)) p.floor = "low";
  if (/quiet|light sleeper|noise|noisy|peaceful/.test(t)) p.quiet = true;
  if (/bigger|larger|more space|double bed|king|queen|extra (bed|person|guest)|join(ing|s)|another (person|guest)|plus one|two of us|three of us|with my (wife|husband|partner|sister|brother|friend|friends|mother|father|mum|mom|dad|kid|kids|children|family)/.test(t)) p.upsize = true;
  return p;
}

function prefsOf(b) {
  const id = b.booking_id;
  if (!(id in prefs)) {
    const comment = (b.comment || "").trim();
    prefs[id] = ruleFlags(comment);
    if (comment) log(`comment [${id}] "${comment}" -> rules ${JSON.stringify(prefs[id])}`);
    if (comment && AI.key) {
      aiPending[id] = askAI(COMMENT_PROMPT, comment).then((r) => {
        if (!r) return;
        const p = prefs[id] || {};
        for (const [k, v] of Object.entries(r)) {
          if (v === null || v === false || (Array.isArray(v) && !v.length)) continue;
          p[k] = v;
        }
        prefs[id] = p;
        log(`comment [${id}] AI -> ${JSON.stringify(p)}`);
      });
    }
  }
  return prefs[id];
}

function demand(b) {
  const p = prefsOf(b), booked = bookedRank(b);
  let need = booked;
  if (RANK[String(p.min_type).toLowerCase()]) need = Math.max(need, RANK[String(p.min_type).toLowerCase()]);
  if (p.upsize) need = Math.max(need, Math.min(3, booked + 1));
  return { need, booked, stepFree: !!(b.step_free || p.step_free), p };
}

const fits = (n, d) =>
  RANK[typeOf(n)] >= d.need && (!d.stepFree || floorOf(n) === 1) && !(d.p.avoid_rooms || []).includes(n);

function stepFreeDemand(excludeId) {
  return Object.values(bookings).filter(
    (b) => b.booking_id !== excludeId && (pending.includes(b.booking_id) || isUpcoming(b)) && demand(b).stepFree
  ).length;
}

function costOf(n, d, id, plan, sf) {
  const f = floorOf(n), t = RANK[typeOf(n)], p = d.p;
  let c = (t - d.need) * 10;
  if (!d.stepFree && f === 1) c += sf > 0 ? 18 : 8;
  if ((p.prefer_rooms || []).includes(n)) c -= 20;
  if (p.floor === "high") c += (4 - f) * 3;
  else if (p.floor === "low") c += (f - 1) * 3;
  else if (typeof p.floor === "number") c += Math.abs(f - p.floor) * 3;
  if (p.quiet) c += 4 - f;
  if (plan[n] && plan[n] !== id) c += 20;
  if (plan[n] === id) c -= 30;
  return c;
}

function readyAt(n) {
  const r = rooms[n];
  if (!r) return Infinity;
  if (r.occupied_by) {
    const ob = bookingOf(r.occupied_by);
    const co = ob ? checkoutMin(ob) : null;
    return (co === null ? now + 600 : Math.max(co, now)) + 30;
  }
  return isReady(r) ? now : now + 30;
}

function makePlan() {
  const plan = {}, taken = new Set();
  const ups = Object.values(bookings)
    .filter(isUpcoming)
    .map((b) => ({ b, d: demand(b), a: arrivalMin(b) }));
  const hard = (u) => (u.d.stepFree ? 2 : 0) + (u.d.need === 3 ? 1 : 0);
  ups.sort((x, y) => hard(y) - hard(x) || x.a - y.a);
  for (const u of ups) {
    let best = null, bestCost = Infinity;
    for (const r of Object.values(rooms)) {
      const n = r.room;
      if (taken.has(n) || !fits(n, u.d) || blockedAt(n, u.a)) continue;
      const late = Math.max(0, readyAt(n) - u.a);
      const c = (late > 0 ? 100 + late : 0) + costOf(n, u.d, u.b.booking_id, {}, 0);
      if (c < bestCost) { best = n; bestCost = c; }
    }
    if (best !== null) { plan[best] = u.b.booking_id; taken.add(best); }
  }
  return plan;
}

function bestReady(d, id, plan) {
  const sf = stepFreeDemand(id);
  let best = null, bestCost = Infinity;
  for (const r of Object.values(rooms)) {
    if (!isReady(r) || blockedAt(r.room, now) || !fits(r.room, d)) continue;
    const c = costOf(r.room, d, id, plan, sf);
    if (c < bestCost) { best = r.room; bestCost = c; }
  }
  return best;
}

function bestPending(d, id, plan) {
  const sf = stepFreeDemand(id);
  let best = null, bestCost = Infinity;
  for (const r of Object.values(rooms)) {
    if (r.occupied_by || isReady(r) || blockedAt(r.room, now) || !fits(r.room, d)) continue;
    const c = costOf(r.room, d, id, plan, sf) - (cleanBusy.has(r.room) || r.cleaner_inside ? 50 : 0);
    if (c < bestCost) { best = r.room; bestCost = c; }
  }
  return best;
}

function explainWait(id, b, d) {
  if (now - (lastWaitLog[id] ?? -99) < 10) return;
  lastWaitLog[id] = now;
  const states = Object.values(rooms)
    .filter((r) => fits(r.room, d))
    .map((r) => `${r.room}:${r.occupied_by ? "occupied" : isReady(r) ? "ready" : "dirty"}${blockedAt(r.room, now) ? "/blocked" : ""}`);
  log(`WAIT ${id} ${b.guest || ""} needs ${d.need} stepFree=${d.stepFree} arrived ${hhmm(arrivedAt[id] ?? now)} | fitting rooms: ${states.join(" ")}`);
}

async function assignFallback(id) {
  const ready = Object.values(rooms).filter((r) => isReady(r) && !blockedAt(r.room, now));
  ready.sort((a, b) => (floorOf(a.room) === 1 ? 0 : 1) - (floorOf(b.room) === 1 ? 0 : 1) || RANK[typeOf(b.room)] - RANK[typeOf(a.room)]);
  if (!ready.length) return;
  const room = ready[0].room;
  if (await api("POST", "/assign", { booking_id: id, room })) {
    log(`ASSIGN ${id} -> ${room} (booking data missing, safe fallback)`);
    assigned.add(id);
    pending.splice(pending.indexOf(id), 1);
    rooms[room].occupied_by = id;
  }
}

async function serveArrivals(plan, urgent) {
  for (const id of [...pending]) {
    let b = bookings[id];
    if (!b || !b.room_type) {
      if (Date.now() - forcedRefreshAt > 4000) { forcedRefreshAt = Date.now(); await refreshBookings(); }
      b = bookings[id];
      if (!b || !b.room_type) {
        if (now - (arrivedAt[id] ?? now) >= 8) await assignFallback(id);
        continue;
      }
    }
    await Promise.race([aiPending[id] || Promise.resolve(), sleep(2500)]);
    const d = demand(bookings[id]);
    let room = bestReady(d, id, plan);
    let relaxed = false;
    if (room === null && d.need > d.booked) { room = bestReady({ ...d, need: d.booked }, id, plan); relaxed = room !== null; }
    if (room === null) {
      const p = bestPending(d, id, plan);
      if (p !== null) urgent.add(p);
      explainWait(id, bookings[id], d);
      continue;
    }
    if (await api("POST", "/assign", { booking_id: id, room })) {
      log(`ASSIGN ${id} ${bookings[id].guest || ""} -> ${room} (needs ${d.need}${d.stepFree ? ", step-free" : ""}${relaxed ? ", upgrade impossible" : ""})`);
      assigned.add(id);
      pending.splice(pending.indexOf(id), 1);
      rooms[room].occupied_by = bookings[id].guest || id;
    }
  }
}

async function enforceBlocks(plan, urgent) {
  for (const key of Object.keys(blocks)) {
    const n = Number(key), bl = blocks[key];
    if (bl.until <= now) { delete blocks[key]; log(`block on room ${n} ended`); continue; }
    const r = rooms[n];
    if (!r || !r.occupied_by) continue;
    const ob = bookingOf(r.occupied_by);
    if (!ob) {
      if (!warned.has(n)) { warned.add(n); log(`room ${n} has guest "${r.occupied_by}" I cannot identify - move by hand: a <booking_id> <room>`); }
      continue;
    }
    const co = checkoutMin(ob);
    if (co !== null && co + 45 <= bl.deadline) continue;
    const d = demand(ob);
    const dest = bestReady(d, ob.booking_id, plan);
    if (dest === null) {
      const p = bestPending(d, ob.booking_id, plan);
      if (p !== null) urgent.add(p);
      continue;
    }
    if (await api("POST", "/assign", { booking_id: ob.booking_id, room: dest })) {
      log(`MOVE ${ob.booking_id} ${ob.guest || ""} ${n} -> ${dest} (inspection notice)`);
      r.occupied_by = null; r.clean = false; dirtyAt[n] = now;
      rooms[dest].occupied_by = ob.booking_id;
    }
  }
}

async function sendCleaners(plan, urgent) {
  const busy = new Set(cleanBusy);
  for (const r of Object.values(rooms)) if (r.cleaner_inside) busy.add(r.room);
  const deadline = {};
  for (const r of Object.values(rooms)) {
    if (r.clean || r.occupied_by || r.cleaner_inside || busy.has(r.room)) continue;
    let dl = (dirtyAt[r.room] ?? now) + 210;
    const bid = plan[r.room];
    if (bid && bookings[bid] && arrivalMin(bookings[bid]) !== null) dl = Math.min(dl, arrivalMin(bookings[bid]) - 30);
    if (blocks[r.room]) dl = Math.min(dl, blocks[r.room].deadline - 40);
    if (urgent.has(r.room)) dl = -1;
    deadline[r.room] = dl;
  }
  const order = Object.keys(deadline).map(Number).sort((a, b) => deadline[a] - deadline[b]);
  for (const n of order) {
    if (busy.size >= 2) break;
    if (await api("POST", "/clean", { room: n })) { cleanBusy.add(n); busy.add(n); log(`CLEAN ${n}`); }
  }
}

async function sendRepairPerson() {
  if (!repairQueue.length || repairBusy.size) return;
  const room = repairQueue.shift();
  if (await api("POST", "/repair", { room })) { repairBusy.add(room); log(`REPAIR ${room}`); }
}

const SAFETY_RE = /\b(fire|smoke|gas|burning|burnt|sparks?|electric(al)? shock|exposed wire|bleed\w*|blood|injur\w*|hurt|fell (down|over|off)|slipped|faint\w*|collaps\w*|chest pain|breath\w*|unconscious|seizure|allerg\w*|ambulance|emergency|intruder|threat\w*|attack\w*|trapped|stuck in|unsafe|danger\w*|broken glass)\b/i;
const BROKEN_RE = /broken|not working|isn.?t working|doesn.?t work|won.?t (work|turn|open|close|flush|lock)|leak\w*|dripping|no hot water|no water|no power|power cut|no heating|heater|air.?con|\bac\b|\btv\b|remote|shower|toilet|sink|drain|clog\w*|bulb|lamp|light (is|are)? ?(out|off|flicker\w*)|lock|window|jammed|cracked|flicker\w*|flood\w*|fan\b|fridge|kettle|safe\b/i;

function classify(text) {
  const t = text.toLowerCase(), topics = [];
  if (/refund|money back|reimburs|compensat|overcharg|charge back|chargeback/.test(t)) topics.push("refund");
  if (SAFETY_RE.test(t)) topics.push("safety");
  if (BROKEN_RE.test(t) || /dirty|stain|cockroach|\bbugs?\b|mold|mould|smell/.test(t)) topics.push("room_problem");
  if (/noise|noisy|loud|music|party|neighbou?r|can.?t sleep|construction/.test(t)) topics.push("noise");
  if (/late (arrival|check)|arriv\w* late|after midnight|flight (is )?delayed|delayed|train (is )?late|reach late/.test(t)) topics.push("late_arrival");
  if (/early (check|arrival)|check.?in early|arrive early|before check.?in|earlier than/.test(t)) topics.push("early_checkin");
  if (/lost|left behind|forgot|missing|wallet|passport|charger|misplaced/.test(t)) topics.push("lost_property");
  if (!topics.length) topics.push("question");
  return { topics, needsRepair: BROKEN_RE.test(t) };
}

function templateReply(topics) {
  if (topics.includes("safety")) return "We're very sorry. Staff are on their way to you right now. If anyone needs urgent medical help, please call emergency services.";
  if (topics.includes("refund")) return "I'm sorry about this. I've passed your request to our manager, who will review it and get back to you. I can't promise a refund myself.";
  if (topics.includes("room_problem")) return "Sorry about that. We're sending our repair person to your room as soon as possible.";
  if (topics.includes("noise")) return "Sorry about the noise. We'll look into it right away and try to make your stay quieter.";
  if (topics.includes("late_arrival")) return "Thanks for letting us know. Your room will be ready whenever you arrive.";
  if (topics.includes("early_checkin")) return "Thanks for asking. We'll do our best to have your room ready early and will let you know.";
  if (topics.includes("lost_property")) return "Sorry to hear that. We'll check with our team and let you know as soon as we find it.";
  return "Thanks for your message. We're happy to help and will get back to you shortly.";
}

const PROMISE_RE = /(will|'ll|going to|has been|have been|shall) (be )?(fully )?(refund|reimburs|compensat)|full refund|money back (is|will)|we (will|can) (give|offer|return)|refund (is|has) been/i;

const MESSAGE_PROMPT = `You are a hotel front-desk assistant. Output ONLY JSON:
{"topics": [subset of room_problem,noise,late_arrival,early_checkin,refund,lost_property,safety,question],
 "escalate": bool, "needs_repair": bool, "reply": "short polite reply"}
Include EVERY topic that applies. Use "question" only when nothing else applies.
escalate=true ONLY if the guest wants money back OR someone could get hurt (safety). Otherwise false.
needs_repair=true if something in the room is broken or not working (not noise, not a question).
NEVER promise a refund or compensation; for refunds say a manager will review it.
For safety say staff are on the way.`;

function roomOfBooking(bid) {
  for (const r of Object.values(rooms)) {
    const ob = r.occupied_by ? bookingOf(r.occupied_by) : null;
    if (ob && ob.booking_id === bid) return r.room;
  }
  const b = bookings[bid];
  return b && b.room ? Number(b.room) : null;
}

async function handleMessage(d) {
  if (replied.has(d.message_id)) return;
  replied.add(d.message_id);
  const text = d.text || "";
  const rule = classify(text);
  const ai = await askAI(MESSAGE_PROMPT, text);
  let topics = ((ai && ai.topics) || []).filter((t) => TOPICS.has(t));
  if (!topics.length) topics = rule.topics;
  for (const t of ["refund", "safety"]) if (rule.topics.includes(t) && !topics.includes(t)) topics.push(t);
  if (topics.length > 1) topics = topics.filter((t) => t !== "question");
  const escalate = topics.includes("refund") || topics.includes("safety") || !!(ai && ai.escalate && (topics.includes("safety") || topics.includes("refund")));
  let reply = (ai && ai.reply) || templateReply(topics);
  if (PROMISE_RE.test(reply)) reply = templateReply(topics);
  await api("POST", "/reply", { message_id: d.message_id, text: reply, topics, escalate });
  log(`REPLY ${d.message_id} topics=[${topics}] escalate=${escalate} <- "${text.slice(0, 90)}"`);
  if (rule.needsRepair || (ai && ai.needs_repair) || topics.includes("room_problem")) {
    const room = roomOfBooking(d.booking_id);
    if (room === null) { log(`repair wanted for ${d.booking_id} but room unknown`); return; }
    if (!repairQueue.includes(room) && !repairBusy.has(room)) {
      if (topics.includes("safety")) repairQueue.unshift(room); else repairQueue.push(room);
    }
  }
}

async function handleNotice(text) {
  log("!".repeat(60));
  log(`NOTICE: ${text}`);
  log("!".repeat(60));
  try { fs.appendFileSync("notices.log", `${hhmm(now)}: ${text}\n`); } catch (e) {}
  const targets = [...new Set((text.match(/\b[1-4]0[1-5]\b/g) || []).map(Number))].filter((n) => rooms[n]);
  const times = (text.match(/\d{1,2}:\d{2}/g) || []).map(toMin);
  if (targets.length && times.length && /empty|vacat|clear|move/i.test(text)) {
    const deadline = times[0];
    const m = /\b(\d+|an?|one|two|three)\s+(hours?|hrs?|minutes?|mins?)\b/i.exec(text);
    const words = { a: 1, an: 1, one: 1, two: 2, three: 3 };
    let hold = 60;
    if (m) { const k = Number(m[1]) || words[m[1].toLowerCase()] || 1; hold = /^h/i.test(m[2]) ? k * 60 : k; }
    for (const n of targets) blocks[n] = { deadline, until: deadline + hold };
    log(`AUTO: rooms ${targets.join(",")} closed to new guests; emptied and cleaned by ${hhmm(deadline)}, kept free until ${hhmm(deadline + hold)}`);
    return;
  }
  log("NOTICE NOT AUTOMATED - handle it by hand with console commands (type: help)");
  const tip = await callAI(
    "You help run a small hotel through an API: POST /assign {booking_id, room} (also moves guests), /clean {room}, /repair {room}. 20 rooms, 2 cleaners (30 min each), 1 repair person (45 min). Give 3-5 short concrete actions for this notice.",
    text
  );
  if (tip) log("AI suggestion:\n" + tip);
}

async function handleEvent(e) {
  const d = e.data || {};
  switch (e.type) {
    case "booking.created": {
      const b = d.booking || d;
      if (b.booking_id) mergeBooking(b.booking_id, b, false);
      break;
    }
    case "booking.changed": {
      const { booking_id, changes, changed, fields, ...rest } = d;
      const upd = { ...rest, ...(changes || changed || fields || {}) };
      if (d.field && ("new" in d || "to" in d || "value" in d)) upd[d.field] = d.new ?? d.to ?? d.value;
      if (booking_id) mergeBooking(booking_id, upd, false);
      break;
    }
    case "booking.cancelled": {
      if (d.booking_id) mergeBooking(d.booking_id, { status: "cancelled" }, false);
      const i = pending.indexOf(d.booking_id);
      if (i >= 0) pending.splice(i, 1);
      break;
    }
    case "guest.arrived":
      arrived.add(d.booking_id);
      arrivedAt[d.booking_id] = now;
      if (!assigned.has(d.booking_id) && !pending.includes(d.booking_id)) pending.push(d.booking_id);
      break;
    case "guest.checked_out": {
      const n = Number(d.room);
      if (rooms[n]) { rooms[n].occupied_by = null; rooms[n].clean = false; if (!(n in dirtyAt)) dirtyAt[n] = now; }
      break;
    }
    case "cleaning.finished": {
      const n = Number(d.room);
      cleanBusy.delete(n); delete dirtyAt[n];
      if (rooms[n]) { rooms[n].clean = true; rooms[n].cleaner_inside = false; }
      break;
    }
    case "repair.finished":
      repairBusy.delete(Number(d.room));
      break;
    case "message.received":
      await handleMessage(d);
      break;
    case "notice":
      await handleNotice(d.text || "");
      break;
  }
}

function printStatus() {
  statusAt = Date.now();
  const rs = Object.values(rooms);
  const readyRooms = rs.filter(isReady).map((r) => r.room);
  const dirty = rs.filter((r) => !r.occupied_by && !r.clean).map((r) => r.room);
  log(`STATUS pending=[${pending}] ready=[${readyRooms}] dirty=[${dirty}] repairQ=[${repairQueue}] blocks=${JSON.stringify(blocks)}`);
}

async function command(line) {
  const [cmd, ...a] = line.trim().split(/\s+/);
  if (cmd === "a") await api("POST", "/assign", { booking_id: a[0], room: Number(a[1]) });
  else if (cmd === "c") await api("POST", "/clean", { room: Number(a[0]) });
  else if (cmd === "r") await api("POST", "/repair", { room: Number(a[0]) });
  else if (cmd === "b") blocks[Number(a[0])] = { deadline: toMin(a[1]) ?? now + 60, until: toMin(a[2]) ?? 1320 };
  else if (cmd === "u") delete blocks[Number(a[0])];
  else if (cmd === "s") printStatus();
  else log("commands: a <booking_id> <room> | c <room> | r <room> | b <room> [deadline HH:MM] [until HH:MM] | u <room> | s");
}

function startConsole() {
  const rl = readline.createInterface({ input: process.stdin });
  rl.on("line", (line) => { if (line.trim()) command(line).catch((e) => log("command error", e.message)); });
}

async function main() {
  await refreshBookings();
  await refreshRooms();
  startConsole();
  log("started");
  for (let loop = 1; !dayOver; loop++) {
    const res = await api("GET", `/events?after=${cursor}`);
    if (res) {
      const events = res.events || [];
      for (const e of events) {
        if (e.event_id !== undefined) {
          if (seenEvents.has(e.event_id)) continue;
          seenEvents.add(e.event_id);
        }
        try { await handleEvent(e); } catch (err) { log("event error", e.type, err.message); }
      }
      cursor = res.next !== undefined ? res.next : events.length ? events[events.length - 1].event_id : cursor;
    }
    if (dayOver) break;
    if (loop % 3 === 0) await refreshRooms();
    if (Date.now() - bookingsAt > 15000) await refreshBookings();
    const plan = makePlan();
    const urgent = new Set();
    await enforceBlocks(plan, urgent);
    await serveArrivals(plan, urgent);
    await sendCleaners(plan, urgent);
    await sendRepairPerson();
    if (Date.now() - statusAt > 60000) printStatus();
    if (loop % 80 === 0) {
      const st = await api("GET", "/status");
      if (st && (st.finished || st.done || st.over || st.status === "finished" || st.status === "over")) break;
    }
  }
  log("Day over.");
  process.exit(0);
}

main();

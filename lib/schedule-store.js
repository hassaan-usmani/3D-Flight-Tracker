/**
 * schedule-store.js - the list of scheduled flights, kept in one JSON file so
 * it survives a server restart (data/schedule.json by default).
 *
 * The file is written atomically (write a temp file, then rename it over the
 * real one) so a crash in the middle of a write cannot leave half a file.
 * If the file cannot be parsed at start-up it is moved aside to
 * `<file>.corrupt-<time>` and the store starts empty, instead of crashing.
 */

"use strict";

const fs = require("node:fs");
const path = require("node:path");

class ScheduleStore {
  /** @param {string} file path of the JSON file */
  constructor(file) {
    this.file = file;
    /** @type {Map<string, object>} id -> entry (insertion order = creation order) */
    this.entries = new Map();
    this._load();
  }

  _load() {
    let text;
    try {
      text = fs.readFileSync(this.file, "utf8");
    } catch (error) {
      if (error.code === "ENOENT") return; // first start: nothing saved yet
      console.warn(`Could not read ${this.file}: ${error.message}`);
      return;
    }

    try {
      const parsed = JSON.parse(text);
      const list = Array.isArray(parsed) ? parsed : parsed.entries;
      if (!Array.isArray(list)) throw new Error("no entries array");
      for (const entry of list) {
        if (entry && typeof entry.id === "string") this.entries.set(entry.id, entry);
      }
    } catch (error) {
      const aside = `${this.file}.corrupt-${Date.now()}`;
      try {
        fs.renameSync(this.file, aside);
        console.warn(`${this.file} is not valid (${error.message}); moved to ${aside}`);
      } catch (_) { /* nothing more we can do */ }
      this.entries.clear();
    }
  }

  /** Write the file now. */
  save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, entries: [...this.entries.values()] }, null, 2));
    fs.renameSync(tmp, this.file);
  }

  all() {
    return [...this.entries.values()];
  }

  get(id) {
    return this.entries.get(id) || null;
  }

  add(entry) {
    this.entries.set(entry.id, entry);
    this.save();
    return entry;
  }

  remove(id) {
    const existed = this.entries.delete(id);
    if (existed) this.save();
    return existed;
  }
}

module.exports = { ScheduleStore };

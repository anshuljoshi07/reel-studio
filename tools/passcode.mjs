#!/usr/bin/env node
// Make passcodes for named people, and print the PASSCODES value for Vercel.
//
//   node tools/passcode.mjs alice bob            new codes for alice and bob
//   node tools/passcode.mjs carol --into '{"alice":"..."}'   add to an existing value
//   node tools/passcode.mjs --secret             a random SESSION_SECRET / WORKER_TOKEN
//
// Codes are shown ONCE; dashes and case do not matter when typing them.
// Only their SHA-256 goes into Vercel, so a leaked
// environment does not reveal anyone's code. To revoke someone, delete their
// name from PASSCODES and redeploy: their open sessions stop working too.
import crypto from "node:crypto";

const args = process.argv.slice(2);
if (args.includes("--secret")) {
  console.log(crypto.randomBytes(32).toString("base64url"));
  process.exit(0);
}
let into = {};
const i = args.indexOf("--into");
if (i >= 0) {
  into = JSON.parse(args[i + 1]);
  args.splice(i, 2);
}
if (!args.length) {
  console.error("usage: node tools/passcode.mjs <name> [<name>...] [--into '<existing PASSCODES>']");
  process.exit(2);
}
const ALPHABET = "23456789abcdefghjkmnpqrstuvwxyz"; // no 0/o/1/l/i
const code = () => {
  const b = crypto.randomBytes(16);
  const s = [...b].map((x) => ALPHABET[x % ALPHABET.length]).join("");
  return `${s.slice(0, 4)}-${s.slice(4, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}`;
};
for (const name of args) {
  if (!/^[A-Za-z0-9_]{1,32}$/.test(name)) {
    console.error(`"${name}": use letters, digits and _ only`);
    process.exit(2);
  }
  const c = code();
  into[name] = crypto.createHash("sha256").update(c.replace(/-/g, "")).digest("hex");
  console.log(`${name.padEnd(16)} ${c}`);
}
console.log("\nPASSCODES=" + JSON.stringify(into));

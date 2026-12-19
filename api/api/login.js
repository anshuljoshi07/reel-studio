import { LIMITS } from "../lib/config.js";
import { HttpError, clientIp, issueSession, route, whoseCode } from "../lib/http.js";
import { getStore } from "../lib/store.js";

// POST {code} -> {token, user}. Ten tries per IP per 15 minutes.
export default route(["POST"], async ({ req, body }) => {
  const tries = await getStore().incrEx(`login:${clientIp(req)}`, 15 * 60);
  if (tries > LIMITS.loginAttempts) throw new HttpError(429, "too many attempts - wait 15 minutes");
  const user = whoseCode(body.code);
  if (!user) throw new HttpError(401, "that passcode is not valid");
  return { token: issueSession(user), user };
});

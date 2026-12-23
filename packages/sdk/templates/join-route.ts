// Added by “commish add referrals”. It’s yours: change anything here.
import { friendJoined, rememberLink, signUpPath } from "__REFERRALS__";

/**
 * Remembers whose link this is, then sends the friend to sign up. “-” is nobody’s link.
 * An app that can’t see sign-ups itself sends it once someone is signed in, to report
 * their join.
 */
export async function POST(request: Request, { params }: { params: Promise<{ code: string }> }) {
  // Only this app’s own page may say whose link was opened.
  const from = request.headers.get("sec-fetch-site");
  if (!from || from === "same-origin") {
    const { code } = await params;
    if (code !== "-") await rememberLink(code);
    // Not sent yet: the app asks again on a later page load.
    else if (!(await friendJoined())) return new Response(null, { status: 503 });
  }
  if (request.headers.get("accept") === "application/json")
    return new Response(null, { status: 204 });
  return new Response(null, { status: 303, headers: { location: signUpPath } });
}

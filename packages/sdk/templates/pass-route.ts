// Added by “commish add passes”. It’s yours: change anything here.
import { usePass } from "__PASSES__";

/** Someone pressed the button on their pass, and arrived with it. */
export async function POST(request: Request) {
  // Only this app’s own pages may use a pass for whoever is signed in.
  const from = request.headers.get("sec-fetch-site");
  if (from && from !== "same-origin") return Response.json({ status: "nothing" }, { status: 403 });
  try {
    return Response.json({ status: await usePass(await request.text()) });
  } catch (error) {
    console.error("A pass couldn’t be used.", error);
    // Not lost: the next page they open tries again.
    return new Response(null, { status: 503 });
  }
}

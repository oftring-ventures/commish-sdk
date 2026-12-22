// Added by “commish add referrals”. Every sentence in the widget and on a friend’s
// page is here, so you can say it your way.

import { appName } from "__REFERRALS__";
import type { ReferralReward } from "@commish/sdk/referrals";

type Kind = ReferralReward["kind"];
export type Amount = { n: number; kind: Kind; unitName?: string | null };

export const forFriend = (r: ReferralReward): Amount => ({ ...r, n: r.friendAmount });
export const forCustomer = (r: ReferralReward): Amount => ({ ...r, n: r.customerAmount });

const units: Record<Kind, string> = {
  months: "month",
  dollars: "",
  credits: "credits",
  gigabytes: "GB",
  seats: "seats",
  other: "",
};
/** “Exports” reads as “exports” in a sentence. “API calls” and “GB” keep their capitals. */
function unit({ kind, unitName }: Amount, n: number): string {
  const word = (kind === "other" ? (unitName ?? "") : units[kind])
    .trim()
    .replace(/^[A-Z](?=[a-z])/, (letter) => letter.toLowerCase());
  if (!word) return n === 1 ? "reward" : "rewards";
  if (!/[a-z]$/.test(word)) return word;
  if (n === 1) return word.replace(/([^s])s$/, "$1");
  return word.endsWith("s") ? word : `${word}s`;
}
const digits = (n: number) => n.toLocaleString("en-US");

/** “1 month”, “$10”, “500 credits” */
export const amount = (x: Amount) =>
  x.kind === "dollars" ? `$${digits(x.n)}` : `${digits(x.n)} ${unit(x, x.n)}`;
/** “a month”, “$10 off”, “500 credits” */
export function gift(x: Amount): string {
  if (x.kind === "dollars") return `${amount(x)} off`;
  const word = unit(x, 1);
  if (x.n !== 1 || /[A-Z]$/.test(word)) return amount(x);
  return `${/^[aeiou]/i.test(word) ? "an" : "a"} ${word}`;
}
/** The number and the words beside it, for a total. */
export const total = (x: Amount) =>
  x.kind === "dollars"
    ? { number: `$${digits(x.n)}`, label: "earned" }
    : { number: digits(x.n), label: `${unit(x, x.n)} earned` };

export function title(r: ReferralReward): string {
  const friend = gift(forFriend(r));
  const customer = gift(forCustomer(r));
  if (r.kind !== "dollars") return `Give ${friend}, get ${customer}`;
  return friend === customer
    ? `${friend} for each of you`
    : `${friend} for them, ${customer} for you`;
}
const freeMonths = (n: number) => (n === 1 ? "first month is" : `first ${digits(n)} months are`);
export function explain(r: ReferralReward): string {
  const mine =
    r.kind === "months" && r.customerAmount > 1
      ? "Yours come off your next bills, 30 days after they pay."
      : r.kind === "months" || r.kind === "dollars"
        ? "Yours comes off your next bill, 30 days after they pay."
        : `30 days after they pay, you get ${gift(forCustomer(r))}.`;
  if (r.kind === "months") return `Your friend’s ${freeMonths(r.friendAmount)} free. ${mine}`;
  if (r.kind === "dollars") return `Theirs comes off their first payment. ${mine}`;
  return `Your friend gets ${gift(forFriend(r))} when they join. ${mine}`;
}

/** What a customer sends, already written, in their own voice. */
export const subject = `Try ${appName}`;
export const message = (r: ReferralReward, link: string) =>
  `I use ${appName}. ${
    r.kind === "months"
      ? `Your ${freeMonths(r.friendAmount)} free`
      : `You get ${gift(forFriend(r))}`
  } with my link: ${link}`;

/** The page form of the widget. Say who it’s for: “Someone you know loses every good idea”. */
export const pageHeadline = `Someone you know would like ${appName}`;
export const pageLead = (r: ReferralReward) => `Send them your link. ${explain(r)}`;

/** The friend’s page. */
export const invitation = {
  title: `An invitation to ${appName}`,
  headline: (r: ReferralReward, from: string | null) =>
    `${from ?? "A friend"} sent you ${gift(forFriend(r))} ${
      r.kind === "months" ? "of " : r.kind === "dollars" ? "" : "for "
    }${appName}`,
  card: (r: ReferralReward) => {
    const x = forFriend(r);
    if (r.kind === "months") return `${x.n === 1 ? "One month" : amount(x)} of ${appName}`;
    return r.kind === "dollars" ? `${gift(x)} ${appName}` : `${amount(x)} for ${appName}`;
  },
  price: (r: ReferralReward) => (r.kind === "months" ? "Free" : "Yours when you join"),
  detail: (r: ReferralReward) =>
    r.kind === "months"
      ? `Your ${freeMonths(r.friendAmount)} free. ${r.friendAmount === 1 ? "It’s" : "They’re"} added when you choose a plan.`
      : r.kind === "dollars"
        ? `${amount(forFriend(r))} comes off your first payment.`
        : `You get ${gift(forFriend(r))} when you join.`,
  button: (r: ReferralReward) =>
    r.kind === "months" && r.friendAmount === 1
      ? "Start your free month"
      : r.kind === "dollars"
        ? `Get ${gift(forFriend(r))}`
        : `Join ${appName}`,
  thanks: (r: ReferralReward, from: string | null) =>
    from ? `${from} gets ${gift(forCustomer(r))} if you stay.` : null,
};

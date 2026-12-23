// Added by “commish add referrals”. It’s yours: change anything here.

import { friendNames, giveWaiting, referrals, signedInPerson } from "__REFERRALS__";
import { type ReferralCustomer, type ReferralFriend, ReferralsError } from "@commish/sdk/referrals";
import { headers } from "next/headers";
import { type CSSProperties, Suspense } from "react";
import styles from "./referrals.module.css";
import { ShareLink } from "./share-link";
import {
  type Amount,
  amount,
  explain,
  forCustomer,
  message,
  pageHeadline,
  pageLead,
  subject,
  title,
  total,
} from "./words";

type Found = Extract<ReferralCustomer, { status: "found" }>;
const DAY = 86_400_000;

/**
 * A customer’s link, their friends and what they earned. Put it in Settings, or
 * give it a page of its own with <Referrals page />. It shows nothing to visitors,
 * and nothing in Live until you press Go Live in Commish.
 */
export function Referrals({ page = false }: { page?: boolean }) {
  return (
    <Suspense fallback={<p className={styles.loading}>Loading your link…</p>}>
      <Loaded page={page} />
    </Suspense>
  );
}

async function Loaded({ page }: { page: boolean }) {
  const request = await headers();
  if (!referrals.mode) return null;
  const person = await signedInPerson();
  if (!person) return null;
  const customer = await load(person);
  if (customer === "not_live") return null;
  if (customer) giveWaiting();
  const Heading = page ? "h1" : "h2";
  if (!customer)
    return (
      <section className={`${styles.widget} ${styles.card}`} aria-label="Invite friends">
        <Heading className={styles.title}>Invite friends</Heading>
        <p className={styles.lead}>
          We couldn’t load your link. It still works. Refresh the page to see it.
        </p>
      </section>
    );

  const host = request.get("x-forwarded-host") ?? request.get("host") ?? "localhost:3000";
  const protocol =
    request.get("x-forwarded-proto")?.split(",")[0] ??
    (/^(localhost|127\.|\[::1\])/.test(host) ? "http" : "https");
  const url = `${protocol}://${host}/i/${customer.code}`;
  const { reward } = customer;
  const share = (
    <ShareLink url={url} subject={subject} message={message(reward, url)} compact={!page} />
  );
  const test = referrals.mode === "test" ? <em className={styles.tag}>Test</em> : null;
  const earned = <Earned customer={customer} />;
  const friends = <Friends customer={customer} names={await names(customer)} />;

  if (page)
    return (
      <section className={`${styles.widget} ${styles.page}`} aria-label="Invite friends">
        <div className={styles.hero}>
          <h1>{pageHeadline}</h1>
          <p>{pageLead(reward)}</p>
          {share}
        </div>
        <div className={styles.columns}>
          <div>
            <h2 className={styles.title}>Your friends{test}</h2>
            {friends}
          </div>
          <div className={styles.sum}>{earned}</div>
        </div>
        <Powered />
      </section>
    );
  return (
    <section className={`${styles.widget} ${styles.card}`} aria-label="Invite friends">
      <header className={styles.top}>
        <div>
          <h2 className={styles.title}>
            {title(reward)}
            {test}
          </h2>
          <p className={styles.lead}>{explain(reward)}</p>
        </div>
        {earned}
      </header>
      {share}
      {friends}
      <Powered />
    </section>
  );
}

/** Null when Commish can’t be reached, so your page still renders. */
async function load(person: {
  id: string;
  name?: string | null;
}): Promise<Found | "not_live" | null> {
  try {
    let customer = await referrals.customer(person.id);
    if (customer.status === "no_link") {
      await referrals.link({ customerId: person.id, name: person.name ?? null });
      customer = await referrals.customer(person.id);
    }
    return customer.status === "found" ? customer : null;
  } catch (error) {
    return error instanceof ReferralsError && error.code === "not_live" ? "not_live" : null;
  }
}
async function names({ friends }: Found): Promise<Record<string, string>> {
  try {
    return await friendNames(friends.flatMap(({ friendId }) => (friendId ? [friendId] : [])));
  } catch {
    return {};
  }
}

function Earned({ customer }: { customer: Found }) {
  const { reward, earned } = customer;
  const isCurrent = (x: { kind: string; unitName: string | null }) =>
    x.kind === reward.kind && x.unitName === reward.unitName;
  const now = total({ ...reward, n: earned.find(isCurrent)?.amount ?? 0 });
  // Rewards of a kind the app gave before it changed its mind.
  const before = earned.filter((x) => !isCurrent(x)).map((x) => amount({ ...x, n: x.amount }));
  return (
    <p className={styles.earned}>
      <b>{now.number}</b>
      <span>{now.label}</span>
      {before.length ? <span>and {before.join(", ")}</span> : null}
    </p>
  );
}

function Friends({ customer, names }: { customer: Found; names: Record<string, string> }) {
  const called = ({ friendId }: ReferralFriend) => (friendId && names[friendId]) || "A friend";
  const coming = customer.friends.filter(({ status }) =>
    ["joined", "waiting", "review"].includes(status),
  );
  const ended = customer.friends.filter(({ status }) => ["refunded", "refused"].includes(status));
  const done = customer.friends.filter(({ status }) => status === "earned");
  if (!customer.friends.length)
    return (
      <p className={styles.empty}>When a friend joins, you’ll see the day your reward arrives.</p>
    );
  const count = customer.earned.reduce((sum, { rewards }) => sum + rewards, 0);
  return (
    <>
      {coming.length ? (
        <ul className={styles.list}>
          {coming.slice(0, 5).map((friend) => (
            <Timeline
              key={friend.friendId ?? friend.joinedAt}
              friend={friend}
              name={called(friend)}
            />
          ))}
        </ul>
      ) : null}
      {coming.length > 5 ? (
        <p className={styles.more}>{coming.length - 5} more on the way</p>
      ) : null}
      {done.length ? (
        <p className={styles.done}>
          <span className={styles.faces} aria-hidden="true">
            {done.slice(0, 3).map((friend) => (
              <i key={friend.friendId ?? friend.joinedAt} className={styles.face}>
                {called(friend)[0]}
              </i>
            ))}
          </span>
          <span>{people(done.map(called), Math.max(count, done.length))} paid</span>
          <b>+{customer.earned.map((x) => amount({ ...x, n: x.amount })).join(", ")}</b>
        </p>
      ) : null}
      {ended.slice(0, 3).map((friend) => (
        <p key={friend.friendId ?? friend.joinedAt} className={styles.more}>
          {called(friend)}:{" "}
          {friend.status === "refunded" ? "payment refunded, so no reward" : "no reward this time"}
        </p>
      ))}
    </>
  );
}
/** “Omar”, “Omar and Lena”, “Omar, Lena, and 3 more”, or a count when none has a name. */
function people(all: string[], count: number): string {
  const named = all.filter((name) => name !== "A friend").slice(0, count > 3 ? 2 : 3);
  if (!named.length) return count === 1 ? "A friend" : `${count} friends`;
  const rest = count - named.length;
  const parts = rest ? [...named, `${rest} more`] : named;
  if (parts.length < 3) return parts.join(" and ");
  return `${parts.slice(0, -1).join(", ")}, and ${parts.at(-1)}`;
}

const day = (time: number) =>
  new Date(time).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
const days = (time: number) => {
  const n = Math.max(1, Math.ceil(time / DAY));
  return n === 1 ? "1 day" : `${n} days`;
};
/** When their free months end. Without free months, only they know when they’ll pay. */
function firstPayment({ joinedAt, reward }: ReferralFriend): number | null {
  if (reward.kind !== "months") return null;
  const date = new Date(joinedAt);
  const last = new Date(date);
  last.setUTCMonth(last.getUTCMonth() + reward.friendAmount + 1, 0);
  date.setUTCMonth(
    date.getUTCMonth() + reward.friendAmount,
    Math.min(date.getUTCDate(), last.getUTCDate()),
  );
  return date.getTime();
}

/** One friend, on a real calendar. Every mark is a stretch of days, and the filled ones have passed. */
function Timeline({ friend, name }: { friend: ReferralFriend; name: string }) {
  const now = Date.now();
  const joined = Date.parse(friend.joinedAt);
  const paid = friend.paidAt ? Date.parse(friend.paidAt) : null;
  const expected = paid ?? firstPayment(friend);
  const late = !paid && (!expected || expected < now);
  const pays = expected ?? joined + 30 * DAY;
  const arrives = friend.waitsUntil ? Date.parse(friend.waitsUntil) : pays + 30 * DAY;
  const reward: Amount = forCustomer(friend.reward);
  const mine = reward.kind === "months" && reward.n === 1 ? "Your month" : `Your ${amount(reward)}`;
  const line =
    friend.status === "review"
      ? "Being checked"
      : paid
        ? arrives <= now
          ? `${mine} any moment now`
          : `${mine} in ${days(arrives - now)}`
        : late
          ? "Waiting for their first payment"
          : `First payment in ${days(pays - now)}`;

  const span = Math.max(DAY, arrives - joined);
  const at = (time: number) => Math.min(1, Math.max(0, (time - joined) / span));
  const middle = at(pays);
  const marks = 60;
  const reached = Math.round((late ? Math.min(at(now), middle - 0.04) : at(now)) * marks);
  const payMark = Math.round(middle * marks);
  const key = [
    // Too close together to read, so the later one speaks for both.
    ...(middle < 0.25 ? [] : [{ x: 0, word: "Joined", when: day(joined), on: true }]),
    ...(middle > 0.75
      ? []
      : [{ x: middle, word: paid ? "Paid" : "Pays", when: late ? "" : day(pays), on: !!paid }]),
    { x: 1, word: "Yours", when: late ? "" : day(arrives), on: false },
  ];
  return (
    <li className={styles.friend}>
      <p className={styles.who}>
        <span className={styles.face} aria-hidden="true">
          {name[0]}
        </span>
        <b>{name}</b>
        <span>{line}</span>
      </p>
      <div className={styles.days} aria-hidden="true">
        {Array.from({ length: marks + 1 }, (_, i) => (
          <i
            key={i}
            data-on={i <= reached || undefined}
            data-mark={i === 0 || i === payMark || i === marks || undefined}
          />
        ))}
      </div>
      <ol className={styles.key}>
        {key.map(({ x, word, when, on }) => (
          <li key={word} data-on={on || undefined} style={{ "--x": x } as CSSProperties}>
            <b>{word}</b>
            {when ? <span>{when}</span> : null}
          </li>
        ))}
      </ol>
    </li>
  );
}

const Powered = () => (
  <p className={styles.powered}>
    Referrals by <span>Commish</span>
  </p>
);

import { argumentsFor, fail } from "./cli-http.mjs";
import { localOrigin, siteOrigin } from "./referrals-checks.mjs";
import { keyFile, saveLiveKey, stateFile } from "./referrals-live.mjs";
import { explained, item, mark, wrap } from "./referrals-look.mjs";
import { runReferralsCommand, secondsFrom, serverFrom, sharedGuidance } from "./referrals-run.mjs";

export const liveHelp = () => ({
  version: 1,
  status: "help",
  command: "keys --live [options]",
  adds: "The Live key for referrals, in the project that “commish add referrals” set up: it’s saved with your host’s production secrets, and your site uses it after your next deploy.",
  flags: [
    "--site <https://your-site.com>",
    "--host <vercel|other>",
    "--no-open",
    "--wait <seconds>",
    "--api-url <url>",
    "--json",
    "--non-interactive",
  ],
  meanings: {
    "--site": "Where your customers open your app, if your host doesn’t say.",
    "--host": "Saves the key there, and again if it was saved before.",
    "--no-open": "Prints the page to open, and opens nothing itself.",
    "--wait": "How long to stay, in seconds. An hour if you leave it out.",
    "--api-url": "Another address for Commish.",
    "--json": "Progress as JSON lines, and one receipt at the end.",
    "--non-interactive": "Asks for no key press. A person still opens the page.",
  },
  interpretation: `A person allows the key in the browser first. On Vercel, your own signed-in Vercel command-line tool then saves it as COMMISH_REFERRALS_KEY, for production only and as a sensitive one. This command never signs in, links, installs or deploys. For any other host it writes ${keyFile}, a private file git ignores, for you to copy and delete. The key is never printed and never an argument of another program. Then deploy as you usually do. The command opens a page of your site every ten seconds, for up to an hour or --wait, and ends once your site uses the key. Customers get links when you press Go Live in Commish, not before. Rerun the same command to go on where it stopped, or with --host to save the same key again. After Go Live, running it again replaces the key. With --json, progress goes to stderr as JSON lines and one receipt goes to stdout.`,
  progressEvents: [
    "host_found",
    "authorization_required",
    "approved",
    "saved",
    "docker_copies_key",
    "deploy_needed",
    "not_used_yet",
  ],
  exitCodes: {
    0: "site_uses_the_key",
    1: "error",
    2: "resumable_action_needed",
    130: "interrupted",
  },
});

const otherHost = "Or run this with --host other to copy the key yourself.";
const guidance = {
  ...sharedGuidance,
  test_key_missing:
    "This project has no Test key yet. Run “npx commish@latest add referrals” first, then this again.",
  live_key_found: ({ file }) =>
    `COMMISH_REFERRALS_KEY in ${file} is a Live key. It belongs with your host’s secrets only. Remove it there, run “npx commish@latest add referrals” to get your Test key back, then run this again.`,
  test_key_revoked:
    "This project’s Test key was revoked in Commish. Run “npx commish@latest add referrals” to connect it again, then this again.",
  test_only:
    "Commish doesn’t take the key in .env.local for a Test key. Run “npx commish@latest add referrals”, then this again.",
  workspace_suspended: "This workspace can’t use Live right now. Open it in Commish to see why.",
  invalid_request: "Commish didn’t accept that. Check the address you gave with --site.",
  site_missing:
    "Say where your customers open your app, and run this again: npx commish@latest keys --live --site https://your-site.com",
  invalid_site:
    "--site needs your site’s address and nothing after it, such as https://your-site.com.",
  invalid_live_progress: `${stateFile} can’t be read. Delete it, then run this again.`,
  live_run_ended:
    "Another run of this command has just ended with the same key. What it says there is what counts.",
  live_key_dropped:
    "Commish no longer knows this key: a newer request took its place, or it ended. Run this again for a new one. It replaces the one with your host.",
  vercel_missing: `This project is on Vercel, and Vercel’s command-line tool isn’t installed. Install it with “npm install --global vercel”, then run this again. ${otherHost}`,
  vercel_too_old: `Vercel’s command-line tool is too old for this. Update it with “npm install --global vercel@latest”, or in your project if it’s installed there, then run this again. ${otherHost}`,
  vercel_not_linked: `This folder isn’t linked to one Vercel project. Run “vercel link” here, then this again. ${otherHost}`,
  vercel_signed_out: `Vercel’s command-line tool isn’t signed in, or can’t reach Vercel. Run “vercel login”, then this again. ${otherHost}`,
  vercel_project_missing: `Your Vercel account can’t open the project this folder is linked to. Run “vercel link” to choose the right one, or “vercel login” for another account, then run this again. ${otherHost}`,
  vercel_unavailable: `Vercel didn’t say which secrets this project has. Run this again. ${otherHost}`,
  vercel_key_shared:
    "On Vercel, one COMMISH_REFERRALS_KEY is set for production and other environments together, so a Live key would reach all of them. In your project’s settings on Vercel, take production off that one, then run this again.",
  vercel_key_spread:
    "On Vercel, COMMISH_REFERRALS_KEY covers other environments besides production by now, so your Live key reaches those too. In your project’s settings on Vercel, leave only production on it, then run this again.",
  vercel_save_failed: `Vercel didn’t confirm that it saved the key. Your account may not be allowed to change production there. Run this again. ${otherHost}`,
  invalid_arguments: "See “commish keys --live --help”.",
};

const nameOf = (site) => site.replace(/^https?:\/\//, "");
/** For someone who deployed already: this can't see what the host has under that name. */
const deployed = {
  vercel: "Deployed already? Run this again with --host vercel to save the key again.",
  file: "Deployed already? Check that COMMISH_REFERRALS_KEY is with your host’s production secrets.",
};
const waits = {
  no_key: (site, { on }) =>
    `${site} doesn’t have the key yet. It gets it with your next deploy. ${deployed[on]}`,
  test_key: (site, { on }) =>
    `${site} still uses your Test key. Your next deploy brings the Live key. ${deployed[on]}`,
  live_key: (site, { on }) =>
    `${site} has a Live key, but hasn’t used this one yet. Your next deploy brings it. ${deployed[on]}`,
  no_page: (site) =>
    `${site} doesn’t have the referral pages yet. Deploy the code that “commish add referrals” added.`,
  locked: (site) =>
    `${site} asks visitors to sign in, so this can’t see your app. If your customers use another address, stop this and run it again with --site.`,
  unreachable: (site) => `${site} didn’t answer. Trying again.`,
  redirected: (site, { to }) =>
    to
      ? `${site} sends visitors to ${nameOf(to)}. If that’s your site, stop this and run it again with --site ${to}`
      : `${site} sends visitors somewhere else. Stop this and run it again with --site and the address your customers use.`,
};
/** The same events, for a person. */
function eventText(look, { interactive }) {
  const say = {
    host_found: ({ on, projectName, site, earlier }) => [
      ...mark(look),
      "",
      look.bold("Commish referrals, Live"),
      "",
      ...(projectName ? wrap(`Found ${projectName} on Vercel, at ${nameOf(site)}.`, look) : []),
      ...(projectName ? [] : wrap(`Your site is ${nameOf(site)}.`, look)),
      ...wrap(
        earlier
          ? "This goes on with the Live key from an earlier run."
          : on === "vercel"
            ? "This saves one Live key there, with your production secrets."
            : "This makes one Live key for you to save with your host’s production secrets.",
        look,
      ),
    ],
    authorization_required: ({ approvalUrl, pairingCode }) => [
      "",
      "Nothing is saved before you allow it.",
      "",
      interactive ? "Press Enter to open this page:" : "Open this page:",
      `  ${look.bold(approvalUrl)}`,
      `It should show ${look.bold(pairingCode)}. Waiting for you there…`,
    ],
    approved: () => [""],
    saved: ({ on, file, earlier, sensitive }) => [
      ...(on === "vercel"
        ? item(
            look,
            0,
            "✓",
            earlier ? "Saved earlier on Vercel" : "Saved 1 Live key on Vercel",
            sensitive ? "for production, marked sensitive" : "for production",
          )
        : item(look, 0, "✓", earlier ? "Made 1 Live key earlier" : "Made 1 Live key", file)),
      ...item(look, 1, "✓", "Your repository is unchanged"),
      ...(sensitive === false
        ? [
            "",
            ...wrap(
              "Vercel didn’t mark the key sensitive, so people in your Vercel project can read it there. To change that, delete it there and run this again.",
              look,
            ),
          ]
        : []),
      ...(file
        ? [
            "",
            ...wrap(
              `Copy the line in ${file} to your host’s production secrets, then delete the file. Don’t add it to your repository.`,
              look,
            ),
          ]
        : []),
      ...(on === "file" && !file
        ? [
            "",
            ...wrap(
              "The file with the key is gone, so it should be with your host. If it isn’t, run this again with --host other to write it again.",
              look,
            ),
          ]
        : []),
    ],
    docker_copies_key: ({ file, add }) => [
      "",
      ...wrap(
        `Add ${add} to ${file} first, so that a Docker build can’t copy the key into your image.`,
        look,
      ),
    ],
    deploy_needed: ({ site, live, events, noticed }) => [
      "",
      ...wrap(
        `Now deploy ${nameOf(site)} as you usually do.${noticed ? " This notices." : ""}`,
        look,
      ),
      ...(live
        ? []
        : [
            "",
            ...wrap(
              "Your live webhook in Stripe has to send these events to your app. In Test, Stripe’s command-line tool sent all of them. Check that they’re on:",
              look,
            ),
            ...events.map((event) => `  ${event}`),
          ]),
      "",
    ],
    not_used_yet: ({ site, reason, ...more }) =>
      wrap(waits[reason](nameOf(site), more), look, "  ").map((line) => look.dim(line)),
  };
  return (event) => say[event.status]?.(event) ?? [];
}
function resultText(result, look) {
  if (result.status === "help")
    return [
      `commish ${result.command}`,
      "",
      ...wrap(result.adds, look),
      "",
      ...explained(result),
      "",
      ...wrap(result.interpretation, look),
    ];
  if (result.status === "error") return ["", ...wrap(result.guidance ?? result.code, look)];
  if (result.reason === "used_before")
    return wrap(
      "This key was in use before, so this can’t see when your site starts to use it. An earlier Live key stops within the hour, so deploy now. Then run this again to finish.",
      look,
    );
  if (result.status === "waiting")
    return ["", "Stopped waiting. After your deploy, run this again to go on where it stopped."];
  return [
    ...item(look, 2, "✓", `${nameOf(result.site)} uses the Live key`),
    "",
    ...(result.live
      ? wrap("Referrals go on as before. The earlier key stops within an hour.", look)
      : [
          "Now press Go Live in Commish. Every customer gets a link the moment you do:",
          `  ${look.bold(result.page)}`,
        ]),
  ];
}

function optionsFrom(args) {
  const { values, positionals } = argumentsFor(
    args,
    ["site", "host", "api-url", "wait"],
    ["live", "help", "json", "no-open", "non-interactive"],
  );
  if (values.help) return { help: true };
  if (positionals.length || !["vercel", "other", undefined].includes(values.host))
    fail("invalid_arguments");
  const { site } = values;
  return {
    site: site && (siteOrigin(site) ?? localOrigin(site) ?? fail("invalid_site")),
    host: values.host === "other" ? "file" : values.host,
    waitSeconds: secondsFrom(values.wait),
    noOpen: values["no-open"] === true,
    nonInteractive: values["non-interactive"] === true,
    server: values["api-url"] && serverFrom(values["api-url"]),
  };
}

export const runLiveCommand = (args, io) =>
  runReferralsCommand(
    args,
    { help: liveHelp, optionsFrom, run: saveLiveKey, eventText, resultText, guidance },
    io,
  );

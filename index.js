import express from "express";
import crypto from "crypto";

const app = express();
const port = process.env.PORT || 3000;

const webhookSecret = process.env.GITHUB_WEBHOOK_SECRET;

// Map repo name -> Discord webhook URL
const repoToDiscord = {
  "frontend": process.env.DISCORD_WEBHOOK_FRONTEND,
  "stack": process.env.DISCORD_WEBHOOK_STACK,
  "terraform": process.env.DISCORD_WEBHOOK_TERRAFORM,
  ".github": process.env.DISCORD_WEBHOOK_DOT_GITHUB,
  "helm-templates": process.env.DISCORD_WEBHOOK_HELM_TEMPLATES,
  "terraform-modules": process.env.DISCORD_WEBHOOK_TERRAFORM_MODULES,
  "sage": process.env.DISCORD_WEBHOOK_SAGE,
  "project": process.env.DISCORD_WEBHOOK_PROJECT,
  "stack-env": process.env.DISCORD_WEBHOOK_STACK_ENV
};

// Startup validation
if (!webhookSecret) {
  console.error("FATAL: GITHUB_WEBHOOK_SECRET is not set. Exiting.");
  process.exit(1);
}

const configuredRepos = Object.entries(repoToDiscord).filter(([, url]) => url);
if (configuredRepos.length === 0) {
  console.warn("WARNING: No Discord webhook URLs configured. No messages will be sent.");
} else {
  console.log(`Configured Discord webhooks for: ${configuredRepos.map(([name]) => name).join(", ")}`);
}

// Track recent merge commit SHAs to deduplicate push events
const recentMerges = new Map();
const MERGE_TTL_MS = 30_000;

function recordMerge(repo, sha) {
  recentMerges.set(`${repo}:${sha}`, Date.now());
}

function wasMerge(repo, sha) {
  const key = `${repo}:${sha}`;
  const ts = recentMerges.get(key);
  if (!ts) return false;
  if (Date.now() - ts > MERGE_TTL_MS) {
    recentMerges.delete(key);
    return false;
  }
  return true;
}

// Periodically clean stale merge entries
setInterval(() => {
  const now = Date.now();
  for (const [key, ts] of recentMerges) {
    if (now - ts > MERGE_TTL_MS) recentMerges.delete(key);
  }
}, 60_000);

// Keep the raw body so we can verify GitHub's signature
app.use(express.json({
  verify: (req, res, buf) => {
    req.rawBody = buf;
  }
}));

function verifyGitHubSignature(req) {
  const signature = req.header("X-Hub-Signature-256");
  if (!signature) return false;

  const expected = "sha256=" + crypto
    .createHmac("sha256", webhookSecret)
    .update(req.rawBody)
    .digest("hex");

  try {
    return crypto.timingSafeEqual(
      Buffer.from(signature),
      Buffer.from(expected)
    );
  } catch {
    return false;
  }
}

// Embed color constants
const COLORS = {
  push: 0x2ea043,     // green
  prOpened: 0x58a6ff,  // blue
  prMerged: 0x8957e5,  // purple
  approved: 0x2ea043,  // green
  changes: 0xd29922,   // yellow
  reviewRequested: 0x768390, // gray
};

// Simple queue to serialize Discord requests and avoid simultaneous calls
const queue = [];
let processing = false;

async function processQueue() {
  if (processing) return;
  processing = true;

  while (queue.length > 0) {
    const { webhookUrl, body } = queue.shift();
    try {
      await sendToDiscord(webhookUrl, body);
    } catch (err) {
      console.error("Discord delivery failed:", err.message || err);
    }
  }

  processing = false;
}

async function sendToDiscord(webhookUrl, body, attempt = 0) {
  const maxRetries = 3;

  const response = await fetch(webhookUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });

  if (response.status === 429 && attempt < maxRetries) {
    const retryAfter = response.headers.get("Retry-After");
    const parsed = retryAfter ? parseFloat(retryAfter) * 1000 : null;
    // Cap wait at 30s — if Cloudflare says wait 22 hours, the IP is banned and retrying won't help
    const waitMs = parsed && parsed <= 30000
      ? parsed
      : Math.min(1000 * 2 ** attempt, 10000);

    if (parsed && parsed > 30000) {
      console.error(`Cloudflare IP ban detected (Retry-After: ${retryAfter}s). Giving up — not worth waiting.`);
      throw new Error(`Discord Cloudflare ban: Retry-After ${retryAfter}s is too long`);
    }

    console.warn(`Rate limited by Discord, retrying in ${waitMs}ms (attempt ${attempt + 1}/${maxRetries})`);
    await new Promise(r => setTimeout(r, waitMs));
    return sendToDiscord(webhookUrl, body, attempt + 1);
  }

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`Discord webhook failed: ${response.status} ${text.slice(0, 200)}`);
  }
}

function postToDiscord(webhookUrl, embed) {
  if (!webhookUrl) return;
  queue.push({ webhookUrl, body: { embeds: [embed] } });
  processQueue();
}

app.get("/", (req, res) => {
  res.send("wild-ducks-discord-relay is running");
});

app.get("/health", (req, res) => {
  const status = {
    status: "ok",
    webhookSecret: !!webhookSecret,
    configuredRepos: configuredRepos.map(([name]) => name),
    queueLength: queue.length,
  };
  res.json(status);
});

app.post("/github/webhook", (req, res) => {
  if (!verifyGitHubSignature(req)) {
    return res.status(401).send("Invalid signature");
  }

  const event = req.header("X-GitHub-Event");
  const payload = req.body;
  const repo = payload.repository?.name;
  const repoUrl = payload.repository?.html_url;
  const discordWebhook = repoToDiscord[repo];

  if (!repo || !discordWebhook) {
    return res.status(200).send("Ignored");
  }

  // Respond immediately — process Discord post async
  res.status(200).send("Accepted");

  try {
    if (event === "push") {
      const branch = payload.ref?.replace("refs/heads/", "");
      if (branch !== "main" && branch !== "master") return;

      // Deduplicate: skip push if this was a PR merge we already notified about
      const headSha = payload.head_commit?.id;
      if (headSha && wasMerge(repo, headSha)) {
        console.log(`Skipping duplicate push for merge commit ${headSha.slice(0, 7)} in ${repo}`);
        return;
      }

      const commits = payload.commits || [];
      const commitLines = commits
        .slice(0, 5)
        .map(c => `[\`${c.id.slice(0, 7)}\`](${c.url}) ${c.message.split("\n")[0]}`)
        .join("\n");

      postToDiscord(discordWebhook, {
        title: `${commits.length} new commit(s) to ${branch}`,
        description: commitLines || "No commit summary available",
        url: payload.compare,
        color: COLORS.push,
        author: {
          name: payload.pusher?.name || "Someone",
          icon_url: payload.sender?.avatar_url,
        },
        footer: { text: repo },
        timestamp: new Date().toISOString(),
      });
    }

    if (event === "pull_request") {
      const action = payload.action;
      const pr = payload.pull_request;

      if (action === "opened") {
        postToDiscord(discordWebhook, {
          title: `#${pr.number} ${pr.title}`,
          description: pr.body ? pr.body.slice(0, 300) : "",
          url: pr.html_url,
          color: COLORS.prOpened,
          author: {
            name: `${pr.user.login} opened a PR`,
            icon_url: pr.user.avatar_url,
            url: pr.user.html_url,
          },
          footer: { text: repo },
          timestamp: pr.created_at,
        });
      }

      if (action === "closed" && pr.merged) {
        // Record the merge SHA so the subsequent push event is deduplicated
        if (pr.merge_commit_sha) {
          recordMerge(repo, pr.merge_commit_sha);
        }

        postToDiscord(discordWebhook, {
          title: `#${pr.number} ${pr.title}`,
          url: pr.html_url,
          color: COLORS.prMerged,
          author: {
            name: `${pr.merged_by?.login || "unknown"} merged a PR`,
            icon_url: pr.merged_by?.avatar_url,
            url: pr.merged_by?.html_url,
          },
          footer: { text: repo },
          timestamp: pr.merged_at,
        });
      }

      if (action === "review_requested") {
        const reviewer = payload.requested_reviewer?.login || payload.requested_team?.name || "someone";
        postToDiscord(discordWebhook, {
          title: `#${pr.number} ${pr.title}`,
          url: pr.html_url,
          color: COLORS.reviewRequested,
          author: {
            name: `${payload.sender?.login} requested review from ${reviewer}`,
            icon_url: payload.sender?.avatar_url,
            url: payload.sender?.html_url,
          },
          footer: { text: repo },
          timestamp: new Date().toISOString(),
        });
      }
    }

    if (event === "pull_request_review") {
      const review = payload.review;
      const pr = payload.pull_request;

      if (review.state === "approved") {
        postToDiscord(discordWebhook, {
          title: `#${pr.number} ${pr.title}`,
          url: pr.html_url,
          color: COLORS.approved,
          author: {
            name: `${review.user.login} approved`,
            icon_url: review.user.avatar_url,
            url: review.user.html_url,
          },
          footer: { text: repo },
          timestamp: review.submitted_at,
        });
      }

      if (review.state === "changes_requested") {
        postToDiscord(discordWebhook, {
          title: `#${pr.number} ${pr.title}`,
          description: review.body ? review.body.slice(0, 300) : "",
          url: pr.html_url,
          color: COLORS.changes,
          author: {
            name: `${review.user.login} requested changes`,
            icon_url: review.user.avatar_url,
            url: review.user.html_url,
          },
          footer: { text: repo },
          timestamp: review.submitted_at,
        });
      }
    }
  } catch (error) {
    console.error(`Error processing ${event} for ${repo}:`, error.message || error);
  }
});

app.listen(port, () => {
  console.log(`Listening on port ${port}`);
});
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

// Keep the raw body so we can verify GitHub's signature
app.use(express.json({
  verify: (req, res, buf) => {
    req.rawBody = buf;
  }
}));

function verifyGitHubSignature(req) {
  const signature = req.header("X-Hub-Signature-256");
  if (!signature || !webhookSecret) return false;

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

async function postToDiscord(webhookUrl, content) {
  if (!webhookUrl) return;

  const response = await fetch(webhookUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ content })
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`Discord webhook failed: ${response.status} ${text}`);
  }
}

app.get("/", (req, res) => {
  res.send("wild-ducks-discord-relay is running");
});

app.post("/github/webhook", async (req, res) => {
  if (!verifyGitHubSignature(req)) {
    return res.status(401).send("Invalid signature");
  }

  const event = req.header("X-GitHub-Event");
  const payload = req.body;
  const repo = payload.repository?.name;
  const discordWebhook = repoToDiscord[repo];

  if (!repo || !discordWebhook) {
    return res.status(200).send("Ignored");
  }

  try {
    if (event === "push") {
      const branch = payload.ref?.replace("refs/heads/", "");
      if (branch !== "main" && branch !== "master") {
        return res.status(200).send("Ignored non-main push");
      }

      const commits = payload.commits || [];
      const commitLines = commits
        .slice(0, 3)
        .map(c => `- ${c.message} (${c.author.name})`)
        .join("\n");

      const content =
        `🚀 **${repo}**: ${payload.pusher?.name || "Someone"} pushed ${commits.length} commit(s) to **${branch}**\n` +
        (commitLines || "- No commit summary available");

      await postToDiscord(discordWebhook, content);
    }

    if (event === "pull_request") {
      const action = payload.action;
      const pr = payload.pull_request;

      if (action === "opened") {
        await postToDiscord(
          discordWebhook,
          `📬 **${repo}**: PR opened by **${pr.user.login}**\n**#${pr.number} ${pr.title}**\n${pr.html_url}`
        );
      }

      if (action === "closed" && pr.merged) {
        await postToDiscord(
          discordWebhook,
          `✅ **${repo}**: PR merged by **${pr.merged_by?.login || "unknown"}**\n**#${pr.number} ${pr.title}**\n${pr.html_url}`
        );
      }
    }

    if (event === "pull_request_review") {
      const review = payload.review;
      const pr = payload.pull_request;

      if (review.state === "approved") {
        await postToDiscord(
          discordWebhook,
          `👍 **${repo}**: PR approved by **${review.user.login}**\n**#${pr.number} ${pr.title}**\n${pr.html_url}`
        );
      }

      if (review.state === "changes_requested") {
        await postToDiscord(
          discordWebhook,
          `🛠️ **${repo}**: Changes requested by **${review.user.login}**\n**#${pr.number} ${pr.title}**\n${pr.html_url}`
        );
      }
    }

    return res.status(200).send("OK");
  } catch (error) {
    console.error(error);
    return res.status(500).send("Server error");
  }
});

app.listen(port, () => {
  console.log(`Listening on port ${port}`);
});
"""Push the cmc-agent-tools implementation to the empty GitHub repo.

GitHub's Git Data API refuses blob creation on an empty repo
(409 "Git Repository is empty"), so the push is two commits:
  1. seed: README.md via the Contents API (creates main + first commit)
  2. feat: all files via the Git Data API on top of the seed commit
Nothing was published before this push, so no published history is
rewritten; afterwards the local clone is reset to the remote HEAD.
"""
import base64
import hashlib
import json
import subprocess
import sys

sys.path.insert(0, "/home/hatch/workspace/custom-connectors/custom.github/bin")
import github_api

REPO = "XirGabby/cmc-agent-tools"
BRANCH = "main"
CLONE = "/home/hatch/workspace/cmc-agent-tools"
FILES = [
    ".env.example",
    ".gitignore",
    "README.md",
    "api/index.ts",
    "package.json",
    "package-lock.json",
    "src/app.ts",
    "src/cmc.ts",
    "src/mcp.ts",
    "src/server.ts",
    "src/tools.ts",
    "tests/cmc.test.ts",
    "tests/live-evidence.json",
    "tests/live-smoke.test.ts",
    "tests/mcp.test.ts",
    "tests/tools.test.ts",
    "tests/x402.test.ts",
    "tsconfig.json",
    "vercel.json",
]
MESSAGE = """feat: CMC agent tools — MCP server + x402 quote API

- src/cmc.ts: dual-transport CMC client (keyed + keyless public-api),
  in-memory cache, exponential backoff on 429/1022/500, quote-list
  parsing, sorted-listings gainers/losers with unsorted fallback +
  short-list top-up
- src/tools.ts + src/mcp.ts: five MCP tools (stdio)
- src/app.ts + api/index.ts: Express + Circle Gateway x402, one paid
  endpoint GET /api/quote?symbol=BTC at $0.005 on Arc Testnet
- tests: 102 mocked tests + one gentle live smoke test; live evidence
  recorded in tests/live-evidence.json (BTC 59323.44, fear/greed 9,
  sorted-listings verified incl. derived top-up)"""


def check(status, payload, what):
    if status not in (200, 201, 202):
        print(f"FAILED {what}: HTTP {status} {json.dumps(payload)[:800]}")
        sys.exit(1)
    return payload


# 0. Confirm the repo is empty. GitHub answers GET refs on an empty repo
# with 409 "Git Repository is empty." (not 404).
s, p = github_api.call("GET", f"/repos/{REPO}/git/refs/heads/{BRANCH}")
if not (s == 409 and "empty" in str(p.get("message", "")).lower()):
    print(f"FAILED precondition: main already exists: HTTP {s} {json.dumps(p)[:300]}")
    sys.exit(1)
print("repo empty: no main ref yet (409 'Git Repository is empty' as expected)")

local_head = subprocess.check_output(
    ["git", "-C", CLONE, "rev-parse", "HEAD"], text=True
).strip()
print("local HEAD (pre-push):", local_head)

# 1. Seed: README.md via the Contents API — the only call that works on
# an empty repo. This creates main + the first commit.
with open(f"{CLONE}/README.md", "rb") as f:
    seed_content = base64.b64encode(f.read()).decode("ascii")
s, p = github_api.call(
    "PUT",
    f"/repos/{REPO}/contents/README.md",
    {"message": "chore: seed empty repo", "content": seed_content, "branch": BRANCH},
)
p = check(s, p, "seed README via contents API")
seed_sha = p["commit"]["sha"]
print("seed commit:", seed_sha)

# 2. Base tree of the seed commit.
s, p = github_api.call("GET", f"/repos/{REPO}/git/commits/{seed_sha}")
p = check(s, p, "get seed commit")
base_tree = p["tree"]["sha"]
print("base tree:", base_tree)


def make_blob(path):
    with open(f"{CLONE}/{path}", "rb") as f:
        raw = f.read()
    # Verify the blob GitHub will store matches the local file hash.
    local_sha = hashlib.sha1(b"blob " + str(len(raw)).encode() + b"\0" + raw).hexdigest()
    content = base64.b64encode(raw).decode("ascii")
    s, p = github_api.call(
        "POST", f"/repos/{REPO}/git/blobs", {"content": content, "encoding": "base64"}
    )
    p = check(s, p, f"blob {path}")
    assert p["sha"] == local_sha, f"blob SHA mismatch for {path}: {p['sha']} != {local_sha}"
    print(f"  blob {path}: {p['sha']}")
    return p["sha"]


tree = [
    {"path": path, "mode": "100644", "type": "blob", "sha": make_blob(path)}
    for path in FILES
]
s, p = github_api.call(
    "POST",
    f"/repos/{REPO}/git/trees",
    {"base_tree": base_tree, "tree": tree},
)
p = check(s, p, "create tree")
tree_sha = p["sha"]
print("new tree:", tree_sha)

s, p = github_api.call(
    "POST",
    f"/repos/{REPO}/git/commits",
    {"message": MESSAGE, "tree": tree_sha, "parents": [seed_sha]},
)
p = check(s, p, "create commit")
commit_sha = p["sha"]
print("new commit:", commit_sha)

# Sanity: the remote commit tree must contain exactly our files.
s, p = github_api.call("GET", f"/repos/{REPO}/git/trees/{tree_sha}?recursive=1")
p = check(s, p, "verify tree")
remote_paths = sorted(t["path"] for t in p["tree"] if t["type"] == "blob")
assert remote_paths == sorted(FILES), (
    f"tree mismatch: {set(remote_paths) ^ set(FILES)}"
)
print("remote tree matches local file list")

s, p = github_api.call(
    "PATCH",
    f"/repos/{REPO}/git/refs/heads/{BRANCH}",
    {"sha": commit_sha},
)
p = check(s, p, "update branch ref")
print("branch now at:", p["object"]["sha"])
print(json.dumps({"repo": REPO, "branch": BRANCH, "head": commit_sha,
                  "seed": seed_sha, "local_head_pre_push": local_head}))

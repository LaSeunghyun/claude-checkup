import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { scan } from "../src/scan";
import { diagnose, RULE_IDS, type DiagnoseCtx } from "../src/scan/findings";
import { isSecretName, readText } from "../src/scan/fsutil";
import { buildGraph } from "../src/scan/graph";
import { buildInventory, redactCommand } from "../src/scan/inventory";
import { buildLinks } from "../src/scan/links";
import { todoFor } from "../src/scan/todo";
import { isSectionKey } from "../src/ui/model";
import { memoryLinks, parseFrontmatter, estimateTokens, summarize } from "../src/scan/text";
import type { Category, FixKind, Finding, Item, Severity, Snapshot } from "../src/shared/types";
import { buildFixtureHome, buildHomeFrom, buildMiniHome, hookLine, type Fixture } from "./fixtures/build";

let dir: string;
let fx: Fixture;
let snap: Snapshot;
let progress: string[] = [];

const find = (id: string): Item => {
  const it = snap.items.find((i) => i.id === id);
  if (!it) throw new Error(`항목 없음: ${id}\n${snap.items.map((i) => i.id).join("\n")}`);
  return it;
};
const rule = (r: string): Finding[] => snap.findings.filter((f) => f.rule === r);
const findingsOf = (id: string): Finding[] => snap.findings.filter((f) => f.items.includes(id));

// design.md 7절(분류·심각도)과 8-2절(고치는 방법)을 그대로 옮긴 표. 규칙을 더하면 여기에도 한 줄 더한다.
// fixKind = 개인 파일 기준, plugin = 플러그인 출처 항목이 낀 경우, outside = .claude 밖 파일이 낀 경우,
// unloaded = MEMORY.md 가 없고 Claude Code 가 메모리로 읽지 않는 폴더(~/.claude/projects/*/memory 가 아닌 곳)
// secret-in-file 은 플러그인 파일을 제외한다(사용자가 못 고치는 예시 키가 맨 위에 뜨지 않게)
const RULE_TABLE: Record<string, { category: Category; severity: Severity[]; fixKind: FixKind; plugin?: FixKind; outside?: FixKind; unloaded?: FixKind }> = {
  "secret-in-file": { category: "risk", severity: ["high"], fixKind: "manual" },
  "memory-index-truncated": { category: "broken", severity: ["high"], fixKind: "claude" },
  "failing-hook": { category: "broken", severity: ["high", "medium"], fixKind: "manual", plugin: "mechanical" },
  "broken-link": { category: "leak", severity: ["medium"], fixKind: "claude" },
  "unreachable-md": { category: "leak", severity: ["medium"], fixKind: "claude", unloaded: "manual" },
  "unread-md": { category: "leak", severity: ["low"], fixKind: "mechanical" },
  "memory-index-near-limit": { category: "waste", severity: ["low"], fixKind: "claude" },
  "unused-plugin": { category: "waste", severity: ["medium"], fixKind: "mechanical" },
  "unused-items": { category: "waste", severity: ["low"], fixKind: "mechanical" },
  "long-skill": { category: "waste", severity: ["low"], fixKind: "claude", plugin: "manual" },
  "duplicate-rule": { category: "waste", severity: ["medium"], fixKind: "claude", outside: "manual" },
  "slow-hook": { category: "waste", severity: ["medium"], fixKind: "manual", plugin: "mechanical" },
  "duplicate-name": { category: "confusion", severity: ["medium"], fixKind: "manual" },
  "similar-description": { category: "confusion", severity: ["low"], fixKind: "claude", plugin: "manual" },
  "missing-description": { category: "confusion", severity: ["medium"], fixKind: "claude", plugin: "manual" },
};

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "cc-fixture-"));
  const now = new Date();
  now.setHours(12, 0, 0, 0); // 자정 근처에서 날짜가 갈리지 않게
  fx = buildFixtureHome(dir, now);
  snap = await scan(fx.home, { now: fx.now, cache: false, onProgress: (p) => progress.push(p.phase) });
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("텍스트 도구", () => {
  test("frontmatter 는 한 줄, 따옴표, 블록 값을 읽는다", () => {
    const fm = parseFrontmatter('---\nname: a\ndescription: >\n  첫 줄\n  둘째 줄\ntitle: "따옴표 값"\n---\n본문\n');
    expect(fm.data.name).toBe("a");
    expect(fm.data.description).toBe("첫 줄 둘째 줄");
    expect(fm.data.title).toBe("따옴표 값");
    expect(fm.body).toBe("본문\n");
  });
  test("요약은 description, 없으면 첫 문단, 300자 이내", () => {
    expect(summarize("설명", "# 제목\n본문")).toBe("설명");
    expect(summarize(undefined, "# 제목\n\n첫 문단 한 줄\n둘째 줄\n\n다음 문단")).toBe("첫 문단 한 줄 둘째 줄");
    expect(Array.from(summarize("가".repeat(500), "")).length).toBe(300);
  });
  test("토큰 추정은 ASCII/4 + 비ASCII/1.5 올림", () => {
    expect(estimateTokens("abcd")).toBe(1);
    expect(estimateTokens("가나다")).toBe(2);
    expect(estimateTokens("abcd가나")).toBe(Math.ceil(1 + 2 / 1.5));
  });
  test("메모리 링크는 코드 안과 외부 주소를 건너뛴다", () => {
    const t = "[a](x.md) [b](https://e.com/y.md) [[wiki]] `[c](z.md)` [d](#anchor)\n```\n[e](w.md)\n```";
    expect(memoryLinks(t)).toEqual({ md: ["x.md"], wiki: ["wiki"] });
  });
});

describe("비밀 파일 보호", () => {
  test("이름 규칙", () => {
    for (const n of [".credentials.json", "atlassian_token.txt", "figma_pat.txt", "my.env", "k.pem", "a.key", "secret.md", "oauth.md"]) expect(isSecretName(n)).toBe(true);
    for (const n of ["SKILL.md", "MEMORY.md", "patterns.md", "settings.json", ".claude.json"]) expect(isSecretName(n)).toBe(false);
  });
  test("readText 는 비밀 이름 파일을 열지 않는다", () => {
    expect(readText(join(fx.home, ".claude", ".credentials.json"))).toBeNull();
    expect(readText(join(fx.home, ".claude", "atlassian_token.txt"))).toBeNull();
    expect(readText(join(fx.home, ".claude", "settings.json"))).not.toBeNull();
  });
  test("스냅샷에 가짜 비밀값이 한 글자도 없다", () => {
    const json = JSON.stringify(snap);
    for (const s of ["FAKESECRET", "FAKECREDENTIAL", "FAKETOKEN", "FAKEFAKE", "SHOULDNOTLEAK", "example.invalid"]) expect(json).not.toContain(s);
    expect(json.match(/sk-[A-Za-z0-9]|ghp_|xox[bp]-|ATATT|figd_|eyJ[A-Za-z0-9_-]{20,}/g) ?? []).toHaveLength(0);
  });
  test("이름 때문에 열지 않은 메모리 파일도 항목으로는 보인다", () => {
    const it = find("memory:project:fx-alpha:secret-token-notes.md");
    expect(it.summary).toContain("읽지 않았어요");
    expect(it.size.chars).toBe(0);
  });
  test("훅 명령 속 비밀 인자는 가린다", () => {
    const h = snap.items.find((i) => i.hook?.command.includes("unrun-hook"));
    expect(h?.hook?.command).toContain("***");
  });
});

describe("보안 보강: 훅 명령 가리기, 막음, 중복", () => {
  const now = new Date();
  now.setHours(12, 0, 0, 0);
  const at = (ms = 0) => new Date(now.getTime() - 60_000 - ms).toISOString();
  const uid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`; // 줄 uuid
  // 임시 홈 하나를 만들고 점검한 뒤 지운다
  async function inMini<T>(commands: string[], transcripts: Record<string, string[]>, then: (s: Snapshot, home: string) => T | Promise<T>): Promise<T> {
    const d = mkdtempSync(join(tmpdir(), "cc-mini-"));
    try {
      const home = buildMiniHome(d, commands, transcripts);
      return await then(await scan(home, { now, cache: false }), home);
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  }
  const hookOf = (s: Snapshot, needle: string) => s.items.find((i) => i.hook?.command.includes(needle))!.hook!;

  test("훅 이름과 id 에 토큰이 없다", async () => {
    const cmds = [
      "npx -y notifier --token=ghp_ABCDEFGHIJKLMNOPQRS",
      "curl https://api.telegram.org/bot123456:ABCdefGHIjklMNOpqr/sendMessage",
      "curl -u user:pass https://h",
      'curl -H "Authorization: Basic dXNlcjpwYXNz" https://h',
      'curl -H "Authorization: token abc123def456" https://h', // Basic/Bearer 가 아닌 방식: 이름 앞 40자에 값이 들어가는 길이
      'curl -H "Authorization: Bot MTIzNDU2Nzg5.Gx7aBc" https://h',
    ];
    const rows = cmds.map((c, i) => hookLine(at(i * 1000), "Stop", c, 10, 0, "hook_success", "", uid(100 + i)));
    await inMini(cmds, { s1: rows }, (s) => {
      const json = JSON.stringify(s);
      const bads = ["ghp_", "ABCdefGHI", "user:pass", "dXNlcjpwYXNz", "abc123def456", "MTIzNDU2Nzg5"];
      for (const bad of bads) expect(json).not.toContain(bad);
      const hooks = s.items.filter((i) => i.hook);
      expect(hooks).toHaveLength(6);
      for (const h of hooks) {
        expect(h.hook!.runs30).toBe(1); // 가려도 대화 기록과는 원문으로 이어진다
        for (const bad of bads) expect(`${h.name} ${h.id}`).not.toContain(bad); // 이름과 id 에도 없다
      }
    });
  });

  test("redactCommand: 모양별로 가리고, 멀쩡한 명령은 그대로 둔다", () => {
    const secret: [string, string][] = [
      ["tool --token=ghp_ABCDEFGHIJKLMNOPQRS", "ghp_"],
      ["tool --token abcdef123", "abcdef123"],
      ["tool --key=abcdef123", "abcdef123"],
      ["tool --key abcdef123", "abcdef123"],
      ["curl https://user:hunter2@host.example/x", "hunter2"],
      ["curl https://api.telegram.org/bot123456:ABCdefGHIjklMNOpqr/sendMessage", "ABCdefGHI"],
      ["curl -X POST https://hooks.slack.com/services/T00000000/B00000000/abcdEFGHijklMNOPqrst", "T00000000"],
      ['curl -H "Authorization: Basic dXNlcjpwYXNz" https://h', "dXNlcjpwYXNz"],
      ["curl -H 'Authorization: Bearer abc.def.ghi' https://h", "abc.def.ghi"],
      ['curl -H "Authorization: token abc123def456" https://h', "abc123def456"],
      ['curl -H "Authorization: Bot MTIzNDU2Nzg5.Gx7aBc" https://h', "MTIzNDU2Nzg5"],
      ["curl -H 'authorization:ApiKey k-12345' https://h", "k-12345"], // 방식 이름이 무엇이든, 콜론 뒤 공백이 없어도
      ['curl -H "Proxy-Authorization: Negotiate YIIabc123" https://h', "YIIabc123"],
      ["curl -u user:pass https://h", "user:pass"],
      ["curl --user user:pass https://h", "user:pass"],
      ["run " + "a1B2c3D4".repeat(4), "a1B2c3D4a1B2c3D4"], // 32자 영숫자 덩어리
    ];
    for (const [cmd, leak] of secret) {
      const out = redactCommand(cmd);
      expect(out).not.toContain(leak);
      expect(out).toContain("***");
    }
    // 음성 대조: 비밀이 아닌 것은 바뀌지 않는다
    for (const ok of [
      "bun run C:/fx/hooks/ok-hook.mjs",
      "git push -u origin main",
      "git clone ssh://git@github.com/o/r.git",
      "curl https://example.com/api/v1/items",
      "run " + "a1B2c3D4".repeat(4).slice(0, 31), // 31자는 덩어리로 보지 않는다
    ]) expect(redactCommand(ok)).toBe(ok);
  });

  test("종료 코드 2는 막음", async () => {
    const guard = "bun run C:/fx/hooks/guard-hook.mjs";
    const bad = "bun run C:/fx/hooks/bad-hook.mjs";
    const rows = [
      ...[0, 1, 2].map((i) => hookLine(at(i * 1000), "Stop", guard, 20, 2, "hook_blocking_error", "", uid(200 + i))),
      hookLine(at(9000), "Stop", bad, 20, 1, "hook_non_blocking_error", "", uid(300)), // 대조: 진짜 실패는 여전히 잡힌다
    ];
    await inMini([guard, bad], { s1: rows }, (s) => {
      expect(hookOf(s, "guard-hook")).toMatchObject({ runs30: 3, failures30: 0, blocked30: 3 });
      expect(hookOf(s, "bad-hook")).toMatchObject({ runs30: 1, failures30: 1, blocked30: 0 });
      const failing = s.findings.filter((f) => f.rule === "failing-hook");
      expect(failing).toHaveLength(1);
      expect(failing[0].items[0]).toContain("bad-hook");
    });
  });

  test("재개 복사본의 훅 기록은 한 번만", async () => {
    const cmd = "bun run C:/fx/hooks/dup-hook.mjs";
    const ok = hookLine(at(6000), "Stop", cmd, 10, 0, "hook_success", "", uid(401));
    const fail = hookLine(at(5000), "Stop", cmd, 30, 1, "hook_non_blocking_error", "", uid(402));
    await inMini([cmd], { a: [ok, fail], b: [ok, fail], c: [fail] }, (s) => {
      expect(hookOf(s, "dup-hook")).toMatchObject({ runs30: 2, failures30: 1 }); // 같은 uuid 줄은 세 파일에 있어도 한 번
    });
    // 대조: uuid 가 다른 두 줄은 따로 센다
    const fail2 = hookLine(at(4000), "Stop", cmd, 30, 1, "hook_non_blocking_error", "", uid(403));
    await inMini([cmd], { a: [fail], b: [fail2] }, (s) => expect(hookOf(s, "dup-hook").failures30).toBe(2));
  });

  test("있는데 JSON 으로 못 읽은 설정 파일은 안내에 나온다", async () => {
    await inMini(["bun run C:/fx/hooks/x-hook.mjs"], {}, async (s0, home) => {
      expect(s0.warnings.join("\n")).not.toContain(".claude.json"); // 대조: 파일이 없으면 안내하지 않는다
      writeFileSync(join(home, ".claude.json"), "{ broken");
      const s = await scan(home, { now, cache: false });
      expect(s.warnings.join("\n")).toContain("~/.claude.json");
    });
  });
});

describe("화면 모델", () => {
  test("isSectionKey 는 자기 이름만 받고 상속 이름(constructor)은 거른다", () => {
    for (const k of ["instruction", "skill", "hook", "mcp"]) expect(isSectionKey(k)).toBe(true);
    for (const k of ["constructor", "toString", "__proto__", "hasOwnProperty", "", null, undefined]) expect(isSectionKey(k as string | null | undefined)).toBe(false);
  });
});

describe("목록 만들기", () => {
  test("진행 단계가 순서대로 나온다", () => {
    expect(progress[0]).toBe("inventory");
    expect(progress).toContain("transcripts");
    expect(progress.at(-1)).toBe("done");
  });
  test("개인 스킬·명령·에이전트와 기본 제공 에이전트", () => {
    expect(snap.items.filter((i) => i.kind === "skill" && i.source.type === "user")).toHaveLength(7);
    expect(find("command:user::hello").summary).toBe("Say hello to the user in a friendly way.");
    expect(find("agent:user::reviewer").enabled).toBe(true);
    expect(snap.items.filter((i) => i.source.type === "builtin" && i.kind === "agent").map((i) => i.name).sort()).toEqual(["Explore", "Plan", "claude-code-guide", "general-purpose", "statusline-setup"]);
  });
  test("기록에만 있는 작업 설명서는 기록에만 있음 항목으로 만들고, 없는 플러그인 이름은 만들지 않는다", () => {
    const b = find("skill:history::not-installed");
    expect(b.usage.count30).toBe(1);
    expect(b.alwaysLoaded).toBeNull();
    expect(snap.items.some((i) => i.name.includes("gone-plugin") || i.name === "old" || i.name === "old-gone")).toBe(false);
    expect(snap.findings.flatMap((f) => f.items)).not.toContain(b.id);
  });
  test("frontmatter 의 description 이 요약이고 H2 가 개요다", () => {
    const g = find("skill:user::good-skill");
    expect(g.summary).toBe("Review pull requests and summarize risky changes for the reviewer.");
    expect(g.outline).toEqual(["사용 시점", "절차"]);
    expect(g.id).toBe(g.id.toLowerCase());
  });
  test("설명이 없으면 첫 문단이 요약", () => {
    expect(find("skill:user::no-desc").summary).toStartWith("This skill has no frontmatter");
  });
  test("플러그인: 켜진 것만 enabled, 프로젝트 전용은 꺼진 채 안내", () => {
    expect(find("plugin:plugin:plugin-a:plugin-a").enabled).toBe(true);
    expect(find("plugin:plugin:plugin-off:plugin-off").enabled).toBe(false);
    const p = find("plugin:plugin:plugin-proj:plugin-proj");
    expect(p.enabled).toBe(false);
    expect(p.summary).toContain("proj-a");
    expect(find("skill:plugin:plugin-proj:proj-skill").enabled).toBe(false);
    expect(find("skill:plugin:plugin-off:good-skill").enabled).toBe(false);
    expect(find("skill:plugin:plugin-a:helper").enabled).toBe(true);
  });
  test("지시문 import 는 별도 항목이고 서로 연결된다", () => {
    const root = find("instruction:user::claude.md");
    const imp = find("instruction:user::rules/style.md");
    expect(root.links.out).toContain(imp.id);
    expect(imp.links.in).toContain(root.id);
    expect(root.alwaysLoaded?.what).toBe("전역 CLAUDE.md");
  });
  test("프로젝트 지시문은 .claude.json 의 실제 폴더에서 읽는다", () => {
    expect(find("instruction:project:proj-a:claude.md").alwaysLoaded).toBeNull();
    find("instruction:project:proj-a:agents.md");
    expect(snap.items.some((i) => i.source.project === "gone")).toBe(false);
  });
  test("연결된 서비스는 이름만 있고 값은 없다", () => {
    const names = snap.items.filter((i) => i.kind === "mcp").map((i) => i.id).sort();
    expect(names).toEqual(["mcp:plugin:plugin-a:psvc", "mcp:project:proj-a:proj-svc", "mcp:user::svc-a", "mcp:user::svc-env"]);
  });
  test("훅은 설정과 플러그인에서 모두 읽는다", () => {
    const ev = snap.items.filter((i) => i.hook).map((i) => `${i.source.type}:${i.hook!.event}`).sort();
    expect(ev).toEqual(["plugin:PostToolUse", "user:PostToolUse", "user:PreToolUse", "user:SessionStart", "user:Stop", "user:UserPromptSubmit"]);
  });
  test("항목마다 id 가 겹치지 않고 daily30 은 길이 30", () => {
    expect(new Set(snap.items.map((i) => i.id)).size).toBe(snap.items.length);
    for (const i of snap.items) expect(i.usage.daily30).toHaveLength(30);
  });
  test("묶음은 종류와 출처로 나뉜다", () => {
    const g = snap.groups.find((x) => x.id === "group:skill:plugin:plugin-a");
    expect(g?.title).toBe("plugin-a");
    expect(g?.items).toContain("skill:plugin:plugin-a:helper");
    expect(snap.groups.find((x) => x.id === "group:agent:builtin:")?.title).toBe("기본 제공");
  });
});

describe("연결된 서비스: 프로젝트 루트 .mcp.json (project 범위)", () => {
  const now = new Date();
  now.setHours(12, 0, 0, 0);
  const at = (k: number) => new Date(now.getTime() - k * 1000).toISOString();

  async function scanMini(then: (s: Snapshot) => void | Promise<void>): Promise<void> {
    const d = mkdtempSync(join(tmpdir(), "cc-mcpjson-"));
    try {
      const home = resolve(d);
      const proj = join(home, "work", "app");
      const call = JSON.stringify({
        type: "assistant",
        uuid: "u-1",
        timestamp: at(1),
        message: { role: "assistant", content: [{ type: "tool_use", id: "toolu_mcpjson", name: "mcp__proj-svc__do", input: {} }] },
      });
      const h = buildHomeFrom(d, {
        ".claude.json": JSON.stringify({ projects: { [proj]: { mcpServers: { "local-svc": { command: "node" } } } } }),
        "work/app/CLAUDE.md": "# app\n",
        "work/app/.mcp.json": JSON.stringify({
          mcpServers: {
            "proj-svc": { type: "http", url: "https://example.invalid/mcp", headers: { Authorization: "Bearer sk-FAKESECRETHEADERVALUE123456" } },
            "local-svc": { command: "npx", args: ["--token", "ghp_FAKESECRETARGVALUE1234567"], env: { API_TOKEN: "ghp_FAKESECRETENVVALUE123456" } }, // 같은 프로젝트의 local 범위가 있으니 새 항목을 만들지 않는다
          },
        }),
        "work/other/.mcp.json": JSON.stringify({ mcpServers: { "other-svc": { command: "node" } } }), // .claude.json 의 projects 에 없는 폴더
        ".claude/projects/-app/s.jsonl": call + "\n",
      });
      await then(await scan(h, { now, cache: false }));
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  }

  test("프로젝트 루트 .mcp.json 의 서버를 project 출처로 읽고, local 범위와 같은 이름은 한 번만 둔다", async () => {
    await scanMini((s) => {
      const mcp = s.items.filter((i) => i.kind === "mcp");
      expect(mcp.map((i) => `${i.source.type}:${i.name}`).sort()).toEqual(["project:local-svc", "project:proj-svc"]);
      const svc = mcp.find((i) => i.name === "proj-svc")!;
      expect(svc.id).toBe("mcp:project:app:proj-svc");
      expect(svc.source).toEqual({ type: "project", project: "app" });
      expect(svc.path).toBe("~/work/app/.mcp.json");
      expect(svc.enabled).toBe(true);
      expect(mcp.find((i) => i.name === "local-svc")!.path).toBe("~/.claude.json");
      expect(s.items.some((i) => i.name === "other-svc")).toBe(false); // projects 에 없는 폴더는 읽지 않는다
    });
  });

  test("이름만 읽고 주소·헤더·인자·환경변수 값은 스냅샷에 없다", async () => {
    await scanMini((s) => {
      const json = JSON.stringify(s);
      for (const bad of ["sk-FAKESECRET", "ghp_FAKESECRET", "example.invalid"]) expect(json).not.toContain(bad);
      expect(s.items.find((i) => i.id === "mcp:project:app:proj-svc")!.summary).toContain("이름만 확인해요");
    });
  });

  test("그 서버를 부른 기록은 프로젝트 항목의 30일 사용으로 붙는다", async () => {
    await scanMini((s) => {
      expect(s.items.find((i) => i.id === "mcp:project:app:proj-svc")!.usage.count30).toBe(1);
      expect(s.items.find((i) => i.id === "mcp:project:app:local-svc")!.usage.count30).toBe(0);
      expect(s.stats.toolCalls30.mcp).toBe(1);
    });
  });
});

describe("지시문: 프로젝트 CLAUDE.md 의 @경로 import", () => {
  const now = new Date();
  now.setHours(12, 0, 0, 0);
  const shared = "- 같은 규칙이 전역과 프로젝트 두 곳에 적혀 있는 긴 문장이에요 12345";

  async function scanMini(then: (s: Snapshot) => void | Promise<void>): Promise<void> {
    const d = mkdtempSync(join(tmpdir(), "cc-projimport-"));
    try {
      const home = resolve(d);
      const proj = join(home, "work", "app");
      const h = buildHomeFrom(d, {
        ".claude.json": JSON.stringify({ projects: { [proj]: {} } }),
        ".claude/CLAUDE.md": `# 전역\n${shared}\n@rules/style.md\n`,
        ".claude/rules/style.md": "# 전역 규칙\n늘 짧게 답한다.\n",
        "work/app/CLAUDE.md": `# app\n${shared}\n@docs/standards.md\n@../shared/team.md\n@docs/missing.md\n`,
        "work/app/AGENTS.md": "# agents\n@agents-doc.md\n",
        "work/app/agents-doc.md": "# AGENTS.md 가 부르는 문서\n",
        "work/app/docs/standards.md": "# standards\n키: ghp_FAKEPROJECTDOCSECRET1234\n@nested/extra.md\n",
        "work/app/docs/nested/extra.md": "# extra\n깊이 2 문서\n",
        "work/shared/team.md": "# team\n팀 공통 문서\n",
      });
      await then(await scan(h, { now, cache: false }));
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  }

  test("프로젝트 CLAUDE.md 안의 @import 를 따라가 항목·링크·그래프 길을 만든다", async () => {
    await scanMini((s) => {
      const byId = (id: string) => s.items.find((i) => i.id === id);
      const root = byId("instruction:project:app:claude.md")!;
      const std = byId("instruction:project:app:docs/standards.md")!;
      const nested = byId("instruction:project:app:docs/nested/extra.md")!;
      const team = byId("instruction:project:app:team.md")!;
      expect([root, std, nested, team].every(Boolean)).toBe(true);
      expect(std.source).toEqual({ type: "project", project: "app" });
      expect(std.path).toBe("~/work/app/docs/standards.md");
      expect(team.path).toBe("~/work/shared/team.md");
      expect(root.links.out).toContain(std.id);
      expect(std.links.in).toContain(root.id);
      expect(std.links.out).toContain(nested.id);
      expect(root.links.out).toContain(team.id);
      // 프로젝트 지시문은 컨텍스트 추정에 넣지 않는다 (전역 CLAUDE.md 처럼 alwaysLoaded 를 붙이지 않는다)
      for (const i of [root, std, nested, team]) expect(i.alwaysLoaded).toBeNull();
      // 없는 파일은 항목이 없고, AGENTS.md 안의 @경로는 따라가지 않는다
      expect(s.items.some((i) => i.name === "missing.md" || i.name === "agents-doc.md")).toBe(false);
      // 연결 그래프: import 로 닿는 파일은 출발점이 아니라 길을 따라 깊이가 붙는다
      const depth = new Map(s.graph.nodes.map((n) => [n.id, n.depth] as const));
      expect(depth.get(root.id)).toBe(0);
      expect(depth.get(std.id)).toBe(1);
      expect(depth.get(nested.id)).toBe(2);
      expect(depth.get(team.id)).toBe(1);
      expect(s.graph.entries).toContain(root.id);
      expect(s.graph.entries).not.toContain(std.id);
    });
  });

  test("가져온 프로젝트 문서도 비밀값·겹치는 규칙 진단에 들어간다", async () => {
    await scanMini((s) => {
      const stdId = "instruction:project:app:docs/standards.md";
      const sec = s.findings.filter((f) => f.rule === "secret-in-file" && f.items.includes(stdId));
      expect(sec).toHaveLength(1);
      expect(sec[0].evidence).toBe("2번째 줄");
      expect(sec[0].fixKind).toBe("manual");
      expect(JSON.stringify(s)).not.toContain("ghp_FAKEPROJECTDOCSECRET1234");
      const dup = s.findings.find((f) => f.rule === "duplicate-rule" && f.items.includes("instruction:project:app:claude.md"))!;
      expect(dup.items.slice().sort()).toEqual(["instruction:project:app:claude.md", "instruction:user::claude.md"]);
      expect(dup.fixKind).toBe("manual"); // .claude 밖 프로젝트 파일이 끼어 앱이 고치지 않는다
    });
  });
});

describe("사용량", () => {
  test("스킬: AI가 고른 것과 직접 부른 것을 나눠 센다", () => {
    const g = find("skill:user::good-skill");
    expect(g.usage.via).toEqual({ model: 3, user: 1 }); // 본 대화 2 + 하위 에이전트 1 / /good-skill 1
    expect(g.usage.count30).toBe(4);
    expect(g.usage.countAll).toBe(5); // 60일 전 1건 포함
    expect(g.usage.daily30[29]).toBe(3);
    expect(g.usage.daily30[28]).toBe(1);
    expect(g.usage.lastUsed).toBeDefined();
  });
  test("재개된 대화가 복사해 온 줄은 두 번 세지 않는다", () => {
    // 복사본 파일이 있어도 사용량·요청·도구 호출 수가 그대로다
    expect(find("skill:user::good-skill").usage.count30).toBe(4);
    expect(find("mcp:user::svc-a").usage.count30).toBe(2);
    expect(snap.stats.prompts30).toBe(6);
    expect(snap.stats.toolCalls30).toEqual({ read: 6, bash: 1, mcp: 3, other: 12 });
  });
  test("스킬 메타 줄과 도구 결과 안의 명령 이름은 세지 않는다", () => {
    expect(find("command:user::hello").usage).toMatchObject({ count30: 1, via: { user: 1 } });
  });
  test("플러그인: plugin:이름 으로 매칭, 이름만이면 개인 스킬이 먼저", () => {
    expect(find("skill:plugin:plugin-a:helper").usage.count30).toBe(1);
    expect(find("skill:user::shared-name").usage.count30).toBe(1);
    expect(find("skill:plugin:plugin-a:shared-name").usage.count30).toBe(0);
    expect(find("command:plugin:plugin-a:run").usage).toMatchObject({ count30: 1, via: { user: 1 } });
  });
  test("30일 밖 사용은 count30 에 안 들어가고 countAll 에만", () => {
    const u = find("skill:user::unused-one").usage;
    expect(u.count30).toBe(0);
    expect(u.countAll).toBe(1);
  });
  test("에이전트: subagent_type, 없으면 general-purpose, 기본 제공도 센다", () => {
    expect(find("agent:user::reviewer").usage.count30).toBe(1);
    expect(find("agent:plugin:plugin-a:plugin-agent").usage.count30).toBe(1);
    expect(find("agent:builtin::explore").usage.count30).toBe(1);
    expect(find("agent:builtin::general-purpose").usage.count30).toBe(1);
  });
  test("연결된 서비스: 서버 이름, 플러그인 서버는 plugin_<플러그인>_<서버>", () => {
    expect(find("mcp:user::svc-a").usage.count30).toBe(2);
    expect(find("mcp:plugin:plugin-a:psvc").usage.count30).toBe(1);
    expect(find("mcp:user::svc-env").usage.count30).toBe(0);
  });
  test("파일 읽힘: 8.3 짧은 홈 이름(WISEBI~1)과 긴 이름이 같은 파일로 매칭", () => {
    expect(find("memory:project:fx-alpha:linked.md").usage.count30).toBe(2);
    expect(find("memory:project:fx-alpha:orphan.md").usage.count30).toBe(0);
  });
  test("플러그인 사용량은 구성의 합", () => {
    expect(find("plugin:plugin:plugin-a:plugin-a").usage.count30).toBe(1 + 1 + 1 + 1); // helper, run, plugin-agent, psvc
    expect(find("plugin:plugin:plugin-unused:plugin-unused").usage.count30).toBe(0);
  });
  test("훅: 실행 횟수, 평균·최대 시간, 실패, 30일 밖 실패는 제외", () => {
    const ok = find("hook:user::userpromptsubmit · ok-hook.mjs");
    expect(ok.hook).toMatchObject({ runs30: 3, avgMs: 200, maxMs: 300, failures30: 0 });
    expect(ok.usage.countAll).toBe(4);
    const slow = find("hook:user::stop · slow-hook.mjs");
    expect(slow.hook).toMatchObject({ runs30: 2, avgMs: 8000, maxMs: 12000, failures30: 0 });
    const bad = find("hook:user::pretooluse · failing-hook.mjs");
    expect(bad.hook).toMatchObject({ runs30: 4, failures30: 3 }); // 역슬래시 명령도 같은 훅으로
    const start = find("hook:user::sessionstart · start-ok.mjs");
    expect(start.hook?.injectedCharsAvg).toBe(120);
    expect(find("hook:user::posttooluse · unrun-hook.mjs").hook?.runs30).toBe(0);
  });
  test("통계: 대화·요청·도구 호출 수", () => {
    expect(snap.stats.sessions30).toBe(2); // 본 대화 + 재개된 복사본. 하위 에이전트와 60일 전 파일 제외
    expect(snap.stats.prompts30).toBe(6); // 일반 3 + 직접 부름 3, 중단·메타·도구 결과·하위 에이전트 제외
    expect(snap.stats.toolCalls30).toEqual({ read: 6, bash: 1, mcp: 3, other: 12 });
    expect(snap.stats.transcriptsScanned).toBe(4);
    expect(snap.window.days).toBe(30);
  });
});

describe("요청 수: compact 요약과 ! 셸 입력은 세지 않는다", () => {
  const now = new Date();
  now.setHours(12, 0, 0, 0);
  const at = (k: number) => new Date(now.getTime() - k * 1000).toISOString();
  const rec = (k: number, content: unknown, extra: Record<string, unknown> = {}) =>
    JSON.stringify({ type: "user", uuid: `p-${k}`, timestamp: at(k), message: { role: "user", content }, ...extra });
  const rows = [
    rec(1, "진짜 요청"), // 세는 요청
    rec(2, "! 없이 bash 정리 방법 알려 줘"), // 기호·단어가 들어가도 일반 요청은 센다
    rec(3, "This session is being continued from a previous conversation that ran out of context.", { isCompactSummary: true, isVisibleInTranscriptOnly: true }), // 표시가 있는 압축 요약
    rec(4, "This session is being continued from a previous conversation that ran out of context. (표시 없는 예전 기록)"), // 문장만 있는 압축 요약
    rec(5, "<bash-input>git status</bash-input>"), // ! 셸 입력
    rec(6, "<bash-stdout>clean</bash-stdout><bash-stderr></bash-stderr>"), // ! 셸 출력
    rec(7, "<local-command-stdout>완료</local-command-stdout>"), // 이미 건너뛰던 대조군
    rec(8, "메타 메시지", { isMeta: true }), // 이미 건너뛰던 대조군
  ];
  const transcript = { ".claude/projects/C--fx-sessions/s.jsonl": rows.join("\n") + "\n" };

  test("compact 요약(표시·문장)과 <bash-input>/<bash-stdout> 는 요청이 아니다", async () => {
    const d = mkdtempSync(join(tmpdir(), "cc-prompts-"));
    try {
      const s = await scan(buildHomeFrom(d, transcript), { now, cache: false });
      expect(s.stats.prompts30).toBe(2);
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });

  test("예전 캐시(v4)에 남은 잘못 센 요청 수는 다시 계산한다", async () => {
    const d = mkdtempSync(join(tmpdir(), "cc-prompts-cache-"));
    try {
      const home = buildHomeFrom(d, transcript);
      await scan(home, { now });
      const cacheFile = join(home, ".claude-checkup", "cache.json");
      const c = JSON.parse(readFileSync(cacheFile, "utf8"));
      c.v = 4; // 예전 버전 캐시로 되돌리고, 그때처럼 잘못 센 요청을 심는다
      (Object.values(c.files)[0] as { a: { ev: [string, string, string][] } }).a.ev.push(
        ["P|prompt", at(9), "stale-1"],
        ["P|prompt", at(10), "stale-2"],
        ["P|prompt", at(11), "stale-3"],
      );
      writeFileSync(cacheFile, JSON.stringify(c));
      const s = await scan(home, { now });
      expect(s.stats.prompts30).toBe(2);
      expect(JSON.parse(readFileSync(cacheFile, "utf8")).v).toBe(5);
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });
});

describe("컨텍스트 추정", () => {
  const part = (k: string) => snap.context.parts.find((p) => p.key === k)!;
  test("합계는 부분의 합이고 예산은 200,000", () => {
    expect(snap.context.budgetTokens).toBe(200000);
    expect(snap.context.totalTokens).toBe(snap.context.parts.reduce((s, p) => s + p.tokens, 0));
    expect(snap.context.unusedTokens).toBe(snap.context.parts.reduce((s, p) => s + p.unusedTokens, 0));
  });
  test("전역 지시문은 CLAUDE.md 와 import 의 합", () => {
    const sum = find("instruction:user::claude.md").alwaysLoaded!.tokens + find("instruction:user::rules/style.md").alwaysLoaded!.tokens;
    expect(part("instructions").tokens).toBe(sum);
  });
  test("MEMORY.md 는 앞 200줄만 센다", () => {
    const trunc = find("memory-index:project:fx-trunc:memory.md");
    expect(trunc.size.lines).toBe(205);
    expect(trunc.alwaysLoaded!.chars).toBeLessThan(trunc.size.chars);
    expect(part("memory-index").tokens).toBe(trunc.alwaysLoaded!.tokens); // 가장 큰 것 기준
  });
  test("안 쓴 양은 30일 0회인 켜진 목록 줄의 합", () => {
    const skills = snap.items.filter((i) => (i.kind === "skill" || i.kind === "command") && i.enabled && i.alwaysLoaded);
    const unused = skills.filter((i) => i.usage.count30 === 0).reduce((s, i) => s + i.alwaysLoaded!.tokens, 0);
    expect(part("skills").unusedTokens).toBe(unused);
    expect(unused).toBeGreaterThan(0);
    expect(find("skill:plugin:plugin-off:good-skill").alwaysLoaded).toBeNull(); // 꺼진 플러그인은 안 센다
  });
  test("시작 훅이 넣는 글은 additional_context 평균", () => {
    expect(part("hooks").tokens).toBe(100); // (100+50 / 50) 평균
  });
});

describe("진단 규칙: 모두 한 번 이상 나온다", () => {
  test("memory-index-truncated", () => {
    const f = rule("memory-index-truncated");
    expect(f).toHaveLength(1);
    expect(f[0].severity).toBe("high");
    expect(f[0].items).toEqual(["memory-index:project:fx-trunc:memory.md"]);
    expect(f[0].evidence).toContain("205줄");
  });
  test("memory-index-near-limit", () => {
    const f = rule("memory-index-near-limit");
    expect(f).toHaveLength(1);
    expect(f[0].severity).toBe("low");
    expect(f[0].items).toEqual(["memory-index:project:fx-near:memory.md"]);
  });
  test("broken-link: 마크다운 링크만 센다. [[위키]] 는 아직 없는 메모리 표시라 제외", () => {
    const f = rule("broken-link");
    expect(f.map((x) => x.items[0]).sort()).toEqual(["memory-index:project:fx-alpha:memory.md", "memory:project:fx-alpha:linked.md"]);
    const linked = f.find((x) => x.items[0].endsWith("linked.md"))!;
    expect(linked.evidence).toContain("gone.md");
    expect(linked.evidence).not.toContain("ghost");
    expect(f.find((x) => x.items[0].includes("memory-index"))?.evidence).toContain("missing.md");
  });
  test("[[위키]] 링크는 대소문자, - _ 차이를 무시하고 이어진다", () => {
    const linked = snap.items.find((x) => x.id === "memory:project:fx-alpha:linked.md")!;
    expect(linked.links.out).toContain("memory:project:fx-alpha:secret-token-notes.md");
  });
  test("unreachable-md: 메모리 폴더마다 1건, 길이 없는 파일만. orphan-memory 규칙은 없다", () => {
    const f = rule("unreachable-md");
    expect(f).toHaveLength(2); // alpha 의 orphan.md, MEMORY.md 가 없는 ~/.claude/memory 의 loose-note.md
    const alpha = f.find((x) => x.items.includes("memory:project:fx-alpha:orphan.md"))!;
    expect(alpha.items).toEqual(["memory:project:fx-alpha:orphan.md"]);
    expect(alpha.category).toBe("leak");
    expect(alpha.fixKind).toBe("claude");
    expect(alpha.severity).toBe("medium");
    expect(alpha.evidence).not.toContain("목차 파일이 없는 폴더");
    const loose = f.find((x) => x.items.includes("memory:user::loose-note.md"))!;
    expect(loose.evidence).toContain("목차 파일이 없는 폴더");
    // ~/.claude/memory 는 Claude Code 가 메모리로 읽는 곳이 아니라서, MEMORY.md 를 만들라고 하지 않고 직접 하는 방법만 알려 준다
    expect(loose.fixKind).toBe("manual");
    expect(loose.steps.join(" ")).toContain("전역 CLAUDE.md");
    expect(loose.steps.join(" ")).toContain("~/.claude/projects/<프로젝트>/memory/");
    expect(loose.steps.join(" ")).not.toContain("새로 만들어요");
    expect(loose.prompt).toContain("전역 CLAUDE.md");
    expect(rule("orphan-memory")).toEqual([]);
  });
  test("MEMORY.md 에 이름만 적힌 파일은 길이 있고 목차와 이어진다", () => {
    const named = snap.items.find((x) => x.id === "memory:project:fx-alpha:named-only.md")!;
    expect(named.links.in).toContain("memory-index:project:fx-alpha:memory.md");
    expect(rule("unreachable-md").flatMap((f) => f.items)).not.toContain(named.id);
    expect(snap.graph.nodes.find((n) => n.id === named.id)!.depth).toBe(1);
  });
  test("unread-md: 길은 있는데 30일 동안 안 읽힌 메모리, 폴더마다 1건", () => {
    const f = rule("unread-md");
    expect(f).toHaveLength(1);
    expect(f[0].category).toBe("leak");
    expect(f[0].fixKind).toBe("mechanical");
    expect(f[0].severity).toBe("low");
    // alpha: 읽힌 linked.md 와 목차, 길 없는 orphan.md 는 빠진다
    expect(f[0].items.sort()).toEqual(["memory:project:fx-alpha:named-only.md", "memory:project:fx-alpha:notes-extra.md", "memory:project:fx-alpha:secret-token-notes.md"]);
  });
  test("secret-in-file: 파일마다 1건, 위험, 줄 번호만 남기고 값은 어디에도 없다", () => {
    const secrets = rule("secret-in-file");
    // 파일마다 1건: 메모리 notes-extra.md(두 줄)와 가짜 홈 good-skill(한 줄). 이름 때문에 안 연 파일은 없다
    expect(secrets.flatMap((x) => x.items).sort()).toEqual(["memory:project:fx-alpha:notes-extra.md", "skill:user::good-skill"]);
    expect(secrets.find((x) => x.items[0] === "skill:user::good-skill")!.evidence).toMatch(/^\d+번째 줄$/);
    const f = secrets.filter((x) => x.items[0].endsWith("notes-extra.md"));
    expect(f).toHaveLength(1);
    expect(f[0].category).toBe("risk");
    expect(f[0].severity).toBe("high");
    expect(f[0].fixKind).toBe("manual");
    expect(f[0].evidence).toBe("6번째 줄 외 1줄");
    expect(f[0].steps.join(" ")).toContain("6, 9번째 줄");
    expect(f[0].prompt).toContain("notes-extra.md");
    expect(f[0].prompt).toContain("6, 9번째 줄");
    const json = JSON.stringify(snap);
    for (const v of ["ghp_FAKE", "xoxb-FAKE", "FAKEFAKE"]) expect(json).not.toContain(v);
    expect(`${f[0].title}${f[0].why}${f[0].fix}${f[0].evidence}${f[0].steps.join("")}${f[0].prompt}`).not.toMatch(/[—–]/);
  });
  test("secret-in-file: 이름 때문에 열지 않은 파일은 검사 대상이 아니다", () => {
    expect(rule("secret-in-file").flatMap((f) => f.items)).not.toContain("memory:project:fx-alpha:secret-token-notes.md");
  });
  test("secret-in-file: 값은 만들어지는 순간부터 없다 (가리기를 거치기 전 diagnose 와 todoFor 결과로 확인)", () => {
    const inv = buildInventory(fx.home);
    const { broken, edges } = buildLinks(inv.entries, inv.plugins, fx.home);
    const ctx: DiagnoseCtx = { entries: inv.entries, plugins: inv.plugins, broken, graph: buildGraph(inv.entries, edges), claudeDir: join(fx.home, ".claude") };
    // 대조: 원문에는 값이 정말 들어 있다 (없으면 아래 단언이 아무것도 못 잡는다)
    const raw = inv.entries.filter((e) => e.item.id === "skill:user::good-skill" || e.item.id === "memory:project:fx-alpha:notes-extra.md");
    expect(raw).toHaveLength(2);
    for (const e of raw) expect(e.text).toMatch(/ghp_FAKEFAKEFAKEFAKE1234/);
    const found = diagnose(ctx).filter((f) => f.rule === "secret-in-file");
    expect(found).toHaveLength(2);
    const byId = new Map(inv.entries.map((e) => [e.item.id, e] as const));
    for (const f of found) {
      const t = todoFor(f, ctx, byId);
      const fields = [f.title, f.why, f.fix, f.evidence, f.items.join(" "), ...t.steps, t.prompt, t.command ?? ""];
      expect(t.steps.length).toBeGreaterThanOrEqual(2);
      for (const text of fields) for (const v of ["ghp_", "xoxb-", "FAKEFAKE"]) expect(text).not.toContain(v);
      expect(JSON.stringify([f, t])).not.toMatch(/ghp_|xoxb-|FAKEFAKE/);
    }
  });
  test("duplicate-rule: 25자 이상 같은 줄이 지시문·MEMORY.md 2곳에", () => {
    const f = rule("duplicate-rule");
    expect(f).toHaveLength(1);
    expect(f[0].items.sort()).toEqual(["instruction:user::claude.md", "memory-index:project:fx-alpha:memory.md"]);
    expect(f[0].evidence).toContain("겹치는 줄 1개");
  });
  test("duplicate-name: 켜진 두 출처만", () => {
    const f = rule("duplicate-name");
    expect(f).toHaveLength(1);
    expect(f[0].items.sort()).toEqual(["skill:plugin:plugin-a:shared-name", "skill:user::shared-name"]);
  });
  test("similar-description: Jaccard 0.5 이상 한 쌍", () => {
    const f = rule("similar-description");
    expect(f).toHaveLength(1);
    expect(f[0].items.sort()).toEqual(["skill:user::sim-one", "skill:user::sim-two"]);
  });
  test("missing-description: 출처마다 1건", () => {
    const f = rule("missing-description");
    expect(f).toHaveLength(1);
    expect(f[0].items.sort()).toEqual(["agent:user::no-desc-agent", "skill:user::no-desc"]);
  });
  test("unused-plugin: 켜져 있고 구성을 한 번도 안 쓴 것", () => {
    const f = rule("unused-plugin");
    expect(f).toHaveLength(1);
    expect(f[0].items).toEqual(["plugin:plugin:plugin-unused:plugin-unused"]);
  });
  test("unused-items: 출처마다 1건, 플러그인 전체가 안 쓰인 경우는 unused-plugin 으로만", () => {
    const f = rule("unused-items");
    const sources = f.map((x) => x.title).sort();
    expect(f).toHaveLength(2);
    expect(sources.join("|")).toContain("플러그인 plugin-a");
    expect(sources.join("|")).toContain("개인 설정");
    const user = f.find((x) => x.title.includes("개인 설정"))!;
    expect(user.items).toContain("skill:user::unused-one");
    expect(user.items).not.toContain("skill:user::good-skill");
    expect(user.items).not.toContain("command:user::hello");
    expect(user.items.some((i) => i.includes("builtin"))).toBe(false);
    expect(f.some((x) => x.items.some((i) => i.includes("plugin-unused")))).toBe(false);
  });
  test("long-skill", () => {
    const f = rule("long-skill");
    expect(f).toHaveLength(1);
    expect(f[0].items).toEqual(["skill:user::long-skill"]);
  });
  test("slow-hook", () => {
    const f = rule("slow-hook");
    expect(f).toHaveLength(1);
    expect(f[0].items).toEqual(["hook:user::stop · slow-hook.mjs"]);
    expect(f[0].severity).toBe("medium");
  });
  test("failing-hook", () => {
    const f = rule("failing-hook");
    expect(f).toHaveLength(1);
    expect(f[0].items).toEqual(["hook:user::pretooluse · failing-hook.mjs"]);
    expect(f[0].severity).toBe("high");
  });
  test("모든 설계 규칙이 나왔다", () => {
    expect([...new Set(snap.findings.map((f) => f.rule))].sort()).toEqual(Object.keys(RULE_TABLE).sort());
  });
});

describe("진단 규칙: 깨끗한 항목은 걸리지 않는다 (음성 대조)", () => {
  test("깨끗한 작업 설명서·에이전트·명령·훅에는 진단이 없다", () => {
    for (const id of [
      "command:user::hello", "agent:user::reviewer", "skill:plugin:plugin-a:helper",
      "hook:user::userpromptsubmit · ok-hook.mjs", "hook:user::sessionstart · start-ok.mjs", "hook:user::posttooluse · unrun-hook.mjs",
    ]) expect(findingsOf(id).map((f) => f.rule)).toEqual([]);
  });
  test("good-skill 은 본문에 가짜 비밀값이 있어서 그 진단 하나만 받는다", () => {
    expect(findingsOf("skill:user::good-skill").map((f) => f.rule)).toEqual(["secret-in-file"]);
  });
  test("깨끗한 메모리 폴더(gamma)와 프로젝트 메모리에는 진단이 없다", () => {
    const clean = snap.items.filter((x) => x.source.project === "fx-gamma" || (x.source.project === "proj-a" && x.kind.startsWith("memory")));
    expect(clean.length).toBe(3 + 2); // gamma 3개 + proj-a 메모리 2개 (대조군이 비어 있지 않다는 확인)
    for (const i of clean) expect(findingsOf(i.id).map((f) => f.rule)).toEqual([]);
  });
  test("꺼진 플러그인의 항목은 어떤 진단에도 안 들어간다", () => {
    const off = snap.items.filter((x) => !x.enabled);
    expect(off.length).toBeGreaterThan(3);
    for (const i of off) expect(findingsOf(i.id)).toEqual([]);
  });
  test("연결된 파일(linked.md, secret-token-notes.md)은 길 없음이 아니다", () => {
    expect(findingsOf("memory:project:fx-alpha:linked.md").map((f) => f.rule)).toEqual(["broken-link"]);
    expect(findingsOf("memory:project:fx-alpha:secret-token-notes.md").map((f) => f.rule)).toEqual(["unread-md"]); // 이어져 있지만 안 읽혔다
  });
  test("쓰인 스킬은 unused-items 에 없다", () => {
    const unused = new Set(rule("unused-items").flatMap((f) => f.items));
    for (const id of ["skill:user::good-skill", "skill:user::shared-name", "skill:plugin:plugin-a:helper", "agent:user::reviewer"]) expect(unused.has(id)).toBe(false);
  });
});

describe("진단 분류와 고치는 방법 (design.md 7절, 8-2절)", () => {
  test("표가 규칙 목록과 같다 (규칙을 더하면 이 표도 더해야 한다)", () => {
    expect(Object.keys(RULE_TABLE).sort()).toEqual([...RULE_IDS].sort());
  });
  test("가짜 홈의 모든 진단이 표대로다", () => {
    for (const f of snap.findings) {
      const want = RULE_TABLE[f.rule];
      expect(want).toBeDefined();
      expect(f.category).toBe(want.category);
      expect(want.severity).toContain(f.severity);
      const plugin = f.items.some((id) => find(id).source.type === "plugin");
      const unloaded = f.evidence.includes("목차 파일이 없는 폴더") && !find(f.items[0]).path!.includes("/.claude/projects/");
      expect(f.fixKind).toBe(plugin && want.plugin ? want.plugin : unloaded && want.unloaded ? want.unloaded : want.fixKind);
    }
  });
  test("위험은 늘 맨 위에 온다", () => {
    expect(snap.findings[0].category).toBe("risk");
    const firstOther = snap.findings.findIndex((f) => f.category !== "risk");
    expect(snap.findings.slice(firstOther).some((f) => f.category === "risk")).toBe(false);
  });

  test("플러그인 파일은 claude 규칙도 manual, 플러그인 훅은 mechanical, .claude 밖 파일이 낀 duplicate-rule 은 manual", async () => {
    const d = mkdtempSync(join(tmpdir(), "cc-fixkind-"));
    try {
      const root = resolve(d);
      const pdir = join(root, ".claude", "plugins", "cache", "mkt", "pp", "1.0.0");
      const proj = join(root, "work", "p");
      const same = "- 같은 규칙이 두 곳에 적혀 있는 긴 문장이에요 12345";
      const desc = "Use this skill to review pull requests and report every problem in detail.";
      const failCmd = 'node "${CLAUDE_PLUGIN_ROOT}/hooks/fail.mjs"';
      const slowCmd = 'node "${CLAUDE_PLUGIN_ROOT}/hooks/slow.mjs"';
      const at = new Date(fx.now.getTime() - 60_000).toISOString();
      const home = buildHomeFrom(d, {
        ".claude/settings.json": JSON.stringify({ enabledPlugins: { "pp@mkt": true } }),
        ".claude/plugins/installed_plugins.json": JSON.stringify({ version: 2, plugins: { "pp@mkt": [{ scope: "user", installPath: pdir, version: "1.0.0" }] } }),
        ".claude/plugins/cache/mkt/pp/1.0.0/.claude-plugin/plugin.json": JSON.stringify({ name: "pp", description: "테스트 플러그인" }),
        ".claude/plugins/cache/mkt/pp/1.0.0/skills/long/SKILL.md": `---\nname: long\ndescription: A very long plugin skill that nobody should read in full.\n---\n\n` + "This sentence is repeated to make the file long. ".repeat(500),
        ".claude/plugins/cache/mkt/pp/1.0.0/skills/nodesc/SKILL.md": "# 설명이 없는 작업 설명서\n본문\n",
        ".claude/plugins/cache/mkt/pp/1.0.0/skills/sim-a/SKILL.md": `---\nname: sim-a\ndescription: ${desc}\n---\n본문 A\n`,
        ".claude/plugins/cache/mkt/pp/1.0.0/skills/sim-b/SKILL.md": `---\nname: sim-b\ndescription: ${desc}\n---\n본문 B\n`,
        ".claude/plugins/cache/mkt/pp/1.0.0/hooks/hooks.json": JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: failCmd }, { type: "command", command: slowCmd }] }] } }),
        ".claude/CLAUDE.md": `# 전역\n${same}\n`,
        ".claude.json": JSON.stringify({ projects: { [proj]: {} } }),
        "work/p/CLAUDE.md": `# 프로젝트\n${same}\n`,
        ".claude/skills/leaky/SKILL.md": "---\nname: leaky\ndescription: 비밀값이 들어 있는 개인 작업 설명서예요.\n---\n키: AKIAABCDEFGHIJKLMNOP\n",
        // 플러그인 파일 안의 키 모양(대개 예시)은 사용자가 못 고치므로 secret-in-file 대상이 아니다 (음성 대조)
        ".claude/plugins/cache/mkt/pp/1.0.0/skills/doc-example/SKILL.md": "---\nname: doc-example\ndescription: Plugin skill that mentions an example token for documentation purposes only.\n---\n예시: ghp_FAKEFAKEFAKEFAKE9999\n",
        ".claude/projects/C--mini/s.jsonl": [hookLine(at, "Stop", failCmd, 10, 1, "hook_non_blocking_error"), hookLine(at, "Stop", slowCmd, 4000)].join("\n") + "\n",
      });
      const s = await scan(home, { now: fx.now, cache: false });
      const one = (r: string): Finding => {
        const f = s.findings.filter((x) => x.rule === r);
        expect(f).toHaveLength(1);
        return f[0];
      };
      for (const r of ["long-skill", "missing-description", "similar-description"]) {
        expect(one(r).items.every((id) => id.includes(":plugin:pp:"))).toBe(true);
        expect(one(r).fixKind).toBe("manual"); // 플러그인 안 파일은 claude 로 고치지 않는다
      }
      expect(one("failing-hook").fixKind).toBe("mechanical"); // claude plugin disable
      expect(one("slow-hook").fixKind).toBe("mechanical");
      const dup = one("duplicate-rule");
      expect(dup.items.sort()).toEqual(["instruction:project:p:claude.md", "instruction:user::claude.md"]);
      expect(dup.fixKind).toBe("manual"); // 프로젝트 저장소 안 파일
      const sec = one("secret-in-file");
      expect(sec.items).toEqual(["skill:user::leaky"]);
      expect(sec.evidence).toBe("5번째 줄");
      expect(sec.fixKind).toBe("manual");
      expect(JSON.stringify(s)).not.toContain("AKIAABCDEFGH");
      expect(JSON.stringify(s)).not.toContain("ghp_FAKE");
      // 음성 대조가 헛돌지 않게: 그 플러그인 파일은 실제로 항목으로 읽혔고 본문에 키 모양이 있다
      const ex = s.items.find((i) => i.id === "skill:plugin:pp:doc-example")!;
      expect(ex.enabled).toBe(true);
      expect(readText(join(pdir, "skills", "doc-example", "SKILL.md"))).toContain("ghp_FAKEFAKEFAKEFAKE9999");
      expect(s.findings.some((f) => f.items.includes(ex.id) && f.rule === "secret-in-file")).toBe(false);
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });

  test("플러그인 훅의 ${CLAUDE_PLUGIN_ROOT} 는 대화 기록에 설치 경로로 펼쳐져 남아도 같은 훅으로 센다", async () => {
    const d = mkdtempSync(join(tmpdir(), "cc-plugin-root-"));
    try {
      const pdir = join(d, ".claude", "plugins", "cache", "mkt", "pp", "1.0.0");
      const failCmd = 'node "${CLAUDE_PLUGIN_ROOT}/hooks/fail.mjs"';
      const slowCmd = 'node "${CLAUDE_PLUGIN_ROOT}/hooks/slow.mjs"';
      // 대화 기록에 남는 command: fail 은 설치 경로가 펼쳐진 꼴(윈도우 역슬래시 포함), slow 는 설정 문자열 그대로
      const failExpanded = `node "${join(pdir, "hooks", "fail.mjs").replace(/\//g, "\\")}"`;
      const at = (k: number) => new Date(fx.now.getTime() - 60_000 * (k + 1)).toISOString();
      const home = buildHomeFrom(d, {
        ".claude/settings.json": JSON.stringify({ enabledPlugins: { "pp@mkt": true } }),
        ".claude/plugins/installed_plugins.json": JSON.stringify({ version: 2, plugins: { "pp@mkt": [{ scope: "user", installPath: pdir, version: "1.0.0" }] } }),
        ".claude/plugins/cache/mkt/pp/1.0.0/.claude-plugin/plugin.json": JSON.stringify({ name: "pp" }),
        ".claude/plugins/cache/mkt/pp/1.0.0/hooks/hooks.json": JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: failCmd }, { type: "command", command: slowCmd }] }] } }),
        ".claude/projects/C--mini/s.jsonl": [
          hookLine(at(0), "Stop", failExpanded, 10, 1, "hook_non_blocking_error"),
          hookLine(at(1), "Stop", failExpanded, 10, 1, "hook_non_blocking_error"),
          hookLine(at(2), "Stop", failExpanded, 10, 1, "hook_non_blocking_error"),
          hookLine(at(3), "Stop", slowCmd, 4000),
        ].join("\n") + "\n",
      });
      const s = await scan(home, { now: fx.now, cache: false });
      const fail = s.items.find((i) => i.id === "hook:plugin:pp:stop · fail.mjs")!;
      const slow = s.items.find((i) => i.id === "hook:plugin:pp:stop · slow.mjs")!;
      expect(fail.hook).toMatchObject({ runs30: 3, failures30: 3 });
      expect(fail.usage.count30).toBe(3);
      expect(slow.hook).toMatchObject({ runs30: 1, avgMs: 4000 }); // 기록이 설정 문자열 그대로여도 맞는다
      const f = s.findings.filter((x) => x.rule === "failing-hook");
      const sl = s.findings.filter((x) => x.rule === "slow-hook");
      expect(f).toHaveLength(1);
      expect(f[0]).toMatchObject({ items: [fail.id], severity: "high", fixKind: "mechanical" });
      expect(sl).toHaveLength(1);
      expect(sl[0]).toMatchObject({ items: [slow.id], severity: "medium", fixKind: "mechanical" });
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });
});

describe("진단 결과 형식", () => {
  test("스냅샷 v2: 모든 진단에 분류와 고치는 방법, 그래프·누수·요약이 있고 요약은 진단 수와 맞는다", () => {
    const cats = ["risk", "broken", "leak", "waste", "confusion"] as const;
    for (const f of snap.findings) {
      expect(cats).toContain(f.category);
      expect(["mechanical", "claude", "manual"]).toContain(f.fixKind);
    }
    for (const k of ["entries", "nodes", "edges"] as const) expect(Array.isArray(snap.graph[k])).toBe(true);
    expect(Object.keys(snap.leaks).sort()).toEqual(["brokenLinks", "unreachable", "unread", "unusedTokens"]);
    expect(snap.leaks).toEqual({ unreachable: 2, brokenLinks: 2, unread: 3, unusedTokens: snap.context.unusedTokens });
    expect(snap.summary.at).toBe(snap.generatedAt);
    expect(snap.summary.totalTokens).toBe(snap.context.totalTokens);
    expect(snap.summary.unusedTokens).toBe(snap.context.unusedTokens);
    expect(snap.summary.leaks).toEqual(snap.leaks);
    expect(Object.keys(snap.summary.byCategory).sort()).toEqual([...cats].sort());
    for (const c of cats) expect(snap.summary.byCategory[c]).toBe(snap.findings.filter((f) => f.category === c).length);
    expect(cats.reduce((n, c) => n + snap.summary.byCategory[c], 0)).toBe(snap.findings.length);
    expect(snap.previous).toBeUndefined();
  });
  test("심각도 순으로 정렬, id 는 유일, 문구는 해요체이고 대시가 없다", () => {
    const order = { high: 0, medium: 1, low: 2 } as const;
    for (let i = 1; i < snap.findings.length; i++) expect(order[snap.findings[i - 1].severity]).toBeLessThanOrEqual(order[snap.findings[i].severity]);
    expect(new Set(snap.findings.map((f) => f.id)).size).toBe(snap.findings.length);
    for (const f of snap.findings) {
      expect(f.title && f.why && f.fix && f.evidence).toBeTruthy();
      expect(f.items.length).toBeGreaterThan(0);
      expect(`${f.title}${f.why}${f.fix}${f.evidence}`).not.toMatch(/[—–]/);
      expect(f.why).toMatch(/요\.?$/);
    }
  });
  test("모든 진단에 순서대로 할 일과 Claude 요청문이 있고, 기본 문장으로 때우지 않는다", () => {
    for (const f of snap.findings) {
      expect(f.steps.length).toBeGreaterThanOrEqual(2);
      expect(f.prompt.length).toBeGreaterThan(20);
      expect(f.prompt).not.toBe(`${f.title}. ${f.fix}`); // todo.ts 의 기본 분기로 빠지지 않았다
      expect(`${f.steps.join("")}${f.prompt}${f.command ?? ""}`).not.toMatch(/[—–]/);
    }
  });
  test("할 일은 그 항목의 이름과 위치를 담는다", () => {
    const up = rule("unused-plugin")[0];
    expect(up.command).toBe("claude plugin disable plugin-unused@mkt");
    expect(up.steps.join(" ")).toContain("/plugin");
    const long = rule("long-skill")[0];
    expect(long.prompt).toContain(find(long.items[0]).path!);
    const bl = rule("broken-link").find((x) => x.items[0].endsWith("linked.md"))!;
    expect(bl.prompt).toContain("gone.md");
    const fail = rule("failing-hook")[0];
    expect(fail.command).toBe(find(fail.items[0]).hook!.command); // 개인 훅은 직접 실행해 볼 명령을 준다
  });
  test("항목의 findings 는 진단의 items 와 서로 맞는다", () => {
    for (const f of snap.findings) for (const id of f.items) expect(find(id).findings).toContain(f.id);
    for (const i of snap.items) for (const fid of i.findings) expect(snap.findings.find((f) => f.id === fid)?.items).toContain(i.id);
  });
});

describe("연결", () => {
  test("본문 속 이름 언급이 연결이 된다", () => {
    const root = find("instruction:user::claude.md");
    expect(root.links.out).toContain("skill:user::good-skill"); // /good-skill
    expect(root.links.out).toContain("agent:user::reviewer"); // `reviewer`
    expect(find("skill:user::good-skill").links.in).toContain(root.id);
  });
  test("플러그인은 구성과 서로 연결된다", () => {
    const p = find("plugin:plugin:plugin-a:plugin-a");
    expect(p.links.out).toEqual(expect.arrayContaining(["skill:plugin:plugin-a:helper", "command:plugin:plugin-a:run", "agent:plugin:plugin-a:plugin-agent", "mcp:plugin:plugin-a:psvc"]));
    expect(find("skill:plugin:plugin-a:helper").links.in).toContain(p.id);
  });
  test("MEMORY.md 는 메모리 파일로 이어진다", () => {
    expect(find("memory-index:project:fx-alpha:memory.md").links.out).toEqual(expect.arrayContaining(["memory:project:fx-alpha:linked.md", "memory:project:fx-alpha:secret-token-notes.md"]));
  });
});

describe("캐시와 예외", () => {
  test("두 번째 실행은 캐시를 쓰고 같은 결과를 낸다", async () => {
    const a = await scan(fx.home, { now: fx.now });
    expect(existsSync(join(fx.home, ".claude-checkup", "cache.json"))).toBe(true);
    const b = await scan(fx.home, { now: fx.now });
    for (const s of [a, b]) {
      s.generatedAt = "";
      s.summary.at = "";
      s.stats.durationMs = 0;
    }
    expect(b).toEqual(a);
    expect(b.stats.prompts30).toBe(6);
  });
  test("파일이 바뀌면 그 파일만 다시 센다", async () => {
    const f = join(fx.home, ".claude", "projects", "C--fx-sessions", "main-session.jsonl");
    const line = JSON.stringify({ type: "assistant", timestamp: new Date(fx.now.getTime() - 5000).toISOString(), message: { content: [{ type: "tool_use", name: "Skill", input: { skill: "good-skill" } }] } });
    appendFileSync(f, line + "\n");
    const s = await scan(fx.home, { now: fx.now });
    expect(s.items.find((i) => i.id === "skill:user::good-skill")?.usage.count30).toBe(5);
  });
  test(".claude 폴더가 없으면 비어 있고 안내가 있다", async () => {
    const empty = mkdtempSync(join(tmpdir(), "cc-empty-"));
    try {
      const s = await scan(empty, { cache: false });
      expect(s.items).toEqual([]);
      expect(s.warnings.join(" ")).toContain(".claude 폴더");
      expect(s.context.totalTokens).toBe(0);
      expect(s.graph).toEqual({ entries: [], nodes: [], edges: [] });
      expect(s.leaks).toEqual({ unreachable: 0, brokenLinks: 0, unread: 0, unusedTokens: 0 });
      expect(s.findings).toEqual([]);
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  });
});

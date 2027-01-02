import { test } from "vitest";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
  CODEX_CONFIG_MAX_BYTES,
  codexConfigPath,
  inspectCodexConfigAuth,
  parseCodexConfigAuth,
  parseCodexConfigModel,
  resolveCodexConfigModel,
} from "./codex_config";
import { rmWithRetry } from "../../shared/utils";

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(dir: string): void {
  rmWithRetry(dir);
}

test("codex config resolves top-level and profile model strings", () => {
  assert.equal(parseCodexConfigModel('model = "gpt-5-codex"\n'), "gpt-5-codex");
  assert.equal(parseCodexConfigModel("model = 'gpt-5-codex'\n"), "gpt-5-codex");
  assert.equal(
    parseCodexConfigModel(
      'model = "top-level"\nprofile = "fast"\n\n[profiles.fast]\nmodel = "profile-model"\n',
    ),
    "profile-model",
  );
  assert.equal(
    parseCodexConfigModel(
      'profile = "quoted"\n\n[profiles."quoted"]\nmodel = "double-quoted-profile"\n',
    ),
    "double-quoted-profile",
  );
  assert.equal(
    parseCodexConfigModel(
      "profile = 'literal'\n\n[profiles.'literal']\nmodel = 'single-quoted-profile'\n",
    ),
    "single-quoted-profile",
  );
  // A selected profile without its own model falls back to the top-level one.
  assert.equal(
    parseCodexConfigModel('model = "fallback"\nprofile = "missing"\n\n[profiles.other]\nmodel = "other"\n'),
    "fallback",
  );
});

test("structural path keys keep quoted dots distinct", () => {
  assert.equal(
    parseCodexConfigModel('model = "real"\n"a.b" = 1\n\n[a]\nb = 2\n'),
    "real",
  );
  assert.equal(
    parseCodexConfigModel(
      'model = "top"\nprofile = "q.x"\n\n[profiles."q.x"]\nmodel = "selected"\n\n[profiles.q.x]\nmodel = "nested"\n',
    ),
    "selected",
  );
  assert.equal(
    parseCodexConfigModel('model = "real"\nextra = { "a.b" = 1, a.b = 2 }\n'),
    "real",
  );
});

test("dotted-key-created tables cannot be reopened by headers", () => {
  assert.equal(
    parseCodexConfigModel('model = "real"\n\n[a]\nb.c = 1\n\n[a.b]\nd = 2\n'),
    null,
  );
  assert.equal(
    parseCodexConfigModel('model = "real"\n\n[a.b.c]\nx = 1\n\n[a.b]\ny = 2\n'),
    "real",
  );
  assert.equal(
    parseCodexConfigModel('model = "real"\n\n[a]\nb.c = 1\n\n[a.b.d]\nx = 2\n'),
    "real",
  );
});

test("codex config ignores comments and unrelated sections", () => {
  const text = [
    '# model = "commented-out"',
    'model = "configured#hash" # trailing comment',
    'profile = "work"',
    "",
    "[model_providers.magpie]",
    'model = "provider-model"',
    "",
    "[mcp_servers.example]",
    'model = "mcp-model"',
    "",
    "[profiles.other]",
    'model = "other-profile"',
    "",
    "[profiles.work]",
    'model = "work-profile" # selected',
    "",
    "[profiles.work.env]",
    'model = "nested-model"',
  ].join("\n");
  assert.equal(parseCodexConfigModel(text), "work-profile");
  assert.equal(parseCodexConfigModel('model = "a#b" # c'), "a#b");
  assert.equal(
    parseCodexConfigModel('notify = [\n  "first",\n  "second",\n]\nmodel = "after-array"\n'),
    "after-array",
  );
  assert.equal(parseCodexConfigModel('\uFEFFmodel = "bom"\n'), "bom");
  assert.equal(
    parseCodexConfigModel('created = 1979-05-27 07:32:00Z\nmodel = "dated"\n'),
    "dated",
  );
});

test("multiline strings and containers never leak a nested model", () => {
  assert.equal(parseCodexConfigModel('model = """gpt-5"""\n'), "gpt-5");
  assert.equal(parseCodexConfigModel("model = '''gpt-5'''\n"), "gpt-5");
  assert.equal(parseCodexConfigModel('model = """\ngpt-5"""\n'), "gpt-5");
  assert.equal(parseCodexConfigModel("model = '''\r\ngpt-5'''\r\n"), "gpt-5");
  assert.equal(parseCodexConfigModel('model = "gpt-5-\\"quoted\\""\n'), 'gpt-5-"quoted"');
  assert.equal(
    parseCodexConfigModel('model = """gpt-5-\\"quoted\\" end"""\n'),
    'gpt-5-"quoted" end',
  );
  assert.equal(
    parseCodexConfigModel('model = """\ngpt-5-\\\n  continued"""\n'),
    "gpt-5-continued",
  );
  assert.equal(
    parseCodexConfigModel('model = """\ngpt-5-\\  \n  continued"""\n'),
    "gpt-5-continued",
  );
  assert.equal(
    parseCodexConfigModel('model = """\ngpt-5-\\\t\r\n  continued"""\n'),
    "gpt-5-continued",
  );
  assert.equal(parseCodexConfigModel('model = """gpt-5""""\n'), 'gpt-5"');
  assert.equal(parseCodexConfigModel("model = '''gpt-5''''\n"), "gpt-5'");
  assert.equal(parseCodexConfigModel('model = """"gpt-5"""\n'), '"gpt-5');

  const injected = [
    'description = """',
    'model = "injected-basic"',
    '"""',
    "literal = '''",
    'model = "injected-literal"',
    "'''",
    "notify = [",
    '  """model = "injected-array" """,',
    '  { model = "injected-inline" },',
    "]",
    'extra = { model = "injected-table" }',
    'model = "real"',
  ].join("\n");
  assert.equal(parseCodexConfigModel(injected), "real");
  // TOML 1.1 allows multiline inline tables with trailing commas; nested keys still must not leak.
  assert.equal(parseCodexConfigModel('extra = {\n  model = "x",\n}\nmodel = "real"\n'), "real");
});

test("malformed codex config returns null instead of guessing", () => {
  assert.equal(parseCodexConfigModel('model = "unterminated\n'), null);
  assert.equal(parseCodexConfigModel('model = "value" trailing\n'), null);
  assert.equal(parseCodexConfigModel("this is not toml\n"), null);
  assert.equal(parseCodexConfigModel('[broken\nmodel = "x"\n'), null);
  assert.equal(parseCodexConfigModel(""), null);
  assert.equal(parseCodexConfigModel('model = "bad\\q"\n'), null);
  assert.equal(parseCodexConfigModel('model = "real"\nthis is not toml\n'), null);
  assert.equal(parseCodexConfigModel('model = "real"\nkey = [1, 2\n'), null);
  assert.equal(parseCodexConfigModel('model = "real"\nkey = "unterminated\n'), null);
  assert.equal(parseCodexConfigModel('model = "real"\nkey = { a = 1\n'), null);
  assert.equal(parseCodexConfigModel('model = "real"\nkey = { a = }\n'), null);
  assert.equal(parseCodexConfigModel('model = "a"\nmodel = "b"\n'), null);
  assert.equal(
    parseCodexConfigModel('[profiles.x]\nmodel = "a"\n\n[profiles.x]\nmodel = "b"\n'),
    null,
  );
  assert.equal(parseCodexConfigModel('model = "a"\n\n[model]\nvalue = 1\n'), null);
  assert.equal(parseCodexConfigModel('[a]\nb = 1\n\n[a.b]\nc = 2\n'), null);
  assert.equal(parseCodexConfigModel('[a.b]\nc = 2\n\n[a]\nb = 1\n'), null);
  assert.equal(parseCodexConfigModel('extra = { model = "x" model = "y" }\nmodel = "real"\n'), null);
  assert.equal(
    parseCodexConfigModel('extra = { model = "x", model = "y" }\nmodel = "real"\n'),
    null,
  );
});

test("codex config path honors HOME and CODEX_HOME", () => {
  assert.equal(codexConfigPath({ CODEX_HOME: "/tmp/codex-home" }), path.join("/tmp/codex-home", "config.toml"));
  assert.equal(codexConfigPath({ HOME: "/custom/home" }), path.join("/custom/home", ".codex/config.toml"));
  assert.equal(
    codexConfigPath({ HOME: "/custom/home", CODEX_HOME: "~/codex-home" }),
    path.join("/custom/home", "codex-home/config.toml"),
  );
  assert.equal(codexConfigPath({ CODEX_HOME: "  " }), path.join(os.homedir(), ".codex/config.toml"));
  assert.equal(codexConfigPath({ HOME: "  " }), path.join(os.homedir(), ".codex/config.toml"));
  assert.equal(codexConfigPath({}), path.join(os.homedir(), ".codex/config.toml"));
});

test("resolveCodexConfigModel reads CODEX_HOME and fails closed", () => {
  const home = tmp("brawn-codex-config-");
  try {
    fs.writeFileSync(
      path.join(home, "config.toml"),
      'model = "auto/deepseek-v4.1-flash"\n',
      "utf8",
    );
    assert.equal(resolveCodexConfigModel({ CODEX_HOME: home }), "auto/deepseek-v4.1-flash");

    fs.writeFileSync(
      path.join(home, "config.toml"),
      "x".repeat(CODEX_CONFIG_MAX_BYTES + 1),
      "utf8",
    );
    assert.equal(resolveCodexConfigModel({ CODEX_HOME: home }), null);

    fs.rmSync(path.join(home, "config.toml"));
    assert.equal(resolveCodexConfigModel({ CODEX_HOME: home }), null);
  } finally {
    cleanup(home);
  }
});

test("resolveCodexConfigModel uses HOME for the .codex fallback", () => {
  const home = tmp("brawn-codex-home-");
  try {
    fs.mkdirSync(path.join(home, ".codex"), { recursive: true });
    fs.writeFileSync(path.join(home, ".codex", "config.toml"), 'model = "home-model"\r\n', "utf8");
    assert.equal(resolveCodexConfigModel({ HOME: home }), "home-model");
  } finally {
    cleanup(home);
  }
});

test("parseCodexConfigAuth detects custom model_provider and openai_base_url without false positives", () => {
  assert.deepEqual(
    parseCodexConfigAuth('model_provider = "magpie"\nmodel = "gpt-5"\n'),
    { modelProvider: "magpie", openaiBaseUrl: null, usesCustomProvider: true },
  );
  assert.deepEqual(
    parseCodexConfigAuth('model_provider = "openai"\n'),
    { modelProvider: "openai", openaiBaseUrl: null, usesCustomProvider: false },
  );
  assert.deepEqual(
    parseCodexConfigAuth('openai_base_url = "http://127.0.0.1:8080/v1"\n'),
    { modelProvider: null, openaiBaseUrl: "http://127.0.0.1:8080/v1", usesCustomProvider: true },
  );
  assert.deepEqual(
    parseCodexConfigAuth(
      'model_provider = "openai"\nprofile = "local"\n\n[profiles.local]\nmodel_provider = "magpie"\n',
    ),
    { modelProvider: "magpie", openaiBaseUrl: null, usesCustomProvider: true },
  );
  assert.equal(parseCodexConfigAuth('model_provider = "unterminated'), null);

  const home = tmp("brawn-codex-auth-");
  try {
    fs.mkdirSync(path.join(home, ".codex"), { recursive: true });
    fs.writeFileSync(
      path.join(home, ".codex", "config.toml"),
      'model_provider = "magpie"\n[model_providers.magpie]\nbase_url = "http://127.0.0.1:18080"\n',
      "utf8",
    );
    const inspected = inspectCodexConfigAuth({ HOME: home });
    assert.equal(inspected?.usesCustomProvider, true);
    assert.equal(inspected?.modelProvider, "magpie");
  } finally {
    cleanup(home);
  }
});

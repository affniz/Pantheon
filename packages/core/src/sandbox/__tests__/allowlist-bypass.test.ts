import { describe, it, expect, beforeAll, afterAll } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Sandbox } from "../sandbox.js";

let base: string;
let project: string;
let sandbox: Sandbox;

beforeAll(() => {
    base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "allowlist-")));
    project = path.join(base, "project");
    fs.mkdirSync(path.join(project, "src"), { recursive: true });
    fs.writeFileSync(path.join(base, "outside.txt"), "outside\n");
    fs.writeFileSync(path.join(project, "in.txt"), "inside\n");
    fs.writeFileSync(path.join(project, "my file.txt"), "inside\n");
    fs.symlinkSync(path.join(base, "outside.txt"), path.join(project, "link.txt"));
    sandbox = Sandbox.create(project);
});
afterAll(() => fs.rmSync(base, { recursive: true, force: true }));

describe("commands that would run something off the allowlist", () => {
    it.each([
        // a program that runs its arguments
        "env sh -c id", "env rm -rf x", "FOO=1 env FOO=2 id",
        // variables that change what an allowed program loads
        "NODE_OPTIONS=--require=./x.js node app.js", "PATH=./bin git status", "GIT_EXTERNAL_DIFF=./x git diff", "LD_PRELOAD=./x.so ls",
        "DYLD_INSERT_LIBRARIES=./x ls", "RIPGREP_CONFIG_PATH=./rc rg x", "npm_config_script_shell=./x npm test", "HOME=. git status",
        // a project file with a trusted name
        "./git status", "tools/git status", "/tmp/git status", "../bin/ls",
        // interpreter code from the command line or stdin
        "node -e'1'", "node -pe 1", "node -p process.env", "node --print 1", "node --eval=1", `node ""-e 1`, "node \\-e 1", `node -"e" 1`,
        "node -r ./x.js app.js", "node --import ./x.js app.js", "node --env-file=.x app.js", "node --test-reporter=./x.js --test",
        "node --no-warnings -e 1", "node --conditions foo -e 1", "echo 1 | node", "echo 1 | node -", "echo 1 | node --no-warnings",
        "python3 -c'1'", "python3 -Ic 1", "python3 -m http.server", "echo 1 | python3", "echo 1 | python3 -", "python -u",
        "echo 1 | bun run -", "bun run --preload ./x app.ts",
        // options naming a program, in every spelling
        "sort --compress-program=./x f", "sort --comp ./x f", "sort -oout f", "sort -uo out f", "uniq in.txt out.txt", "uniq -f 1 in.txt out.txt",
        `find . -ex"ec" id ';'`, "find . -{delete,print}", "find . {-delete,-print}", "rg --p're' ./x y",
        "npm test --script-shell=./x", "pnpm run build --script-shell ./x", "npm run x --node-options=--require=./x",
        "go test -exec ./x", "go build -toolexec=./x", "go run example.com/x@latest", "go env -w GOFLAGS=-toolexec=./x", "cargo run --config x",
        "make --eval='x:;id'", "make CC='$(shell id)'", "make SHELL=./x", "echo x | make -f -",
        // quoting the validator does not model
        "find . $'-delete'",
    ])("refuses %s", (command) => {
        expect(() => sandbox.validateCommand(command)).toThrowError();
    });
});

describe("commands that would change something although they pass for reading", () => {
    it.each([
        // beginnings of long options, which git completes
        "git grep --open-files-in-page=./x y", "git grep --open=./x y", "git grep -nO./x y", "git grep -n -O./x y",
        "git diff --outpu=f", "git log --outp f", "git show --ext HEAD", "git log -p --textcon",
        "git format-patch -1", "git format-patch -o out HEAD~2",
        "git branch foo", "git branch foo HEAD~1", "git branch -q foo", "git branch --del foo", "git branch -vD foo", "git branch -u origin/x",
        "git branch --set-up=origin/x", "git branch --edit", "git branch --unset-upstream", "git branch --track=direct a b", "git branch --force a b",
        "git remote -v add evil http://x", "git remote prune origin", "git remote update",
        "npm version major", "npm version --no-git-tag-version patch", "npm audit fix", "npm audit --omit=dev fix", "pnpm audit --fix",
        "npm test --script-she=./x", "npm test --scr ./x", "npm run x --node-opt=--require=./x",
    ])("refuses %s", (command) => {
        expect(() => sandbox.validateCommand(command)).toThrowError();
    });

    it.each([
        "git branch -vv", "git branch -avv", "git branch --show-current", "git branch --merged main", "git branch --contains HEAD~3", "git branch -r --sort=-committerdate",
        "git branch --list 'fix/*' --format='%(refname:short) %(objectname)'", "git branch --color=never --column",
        "git remote", "git remote get-url origin", "git remote -v show origin", "git log --oneline --only-matching",
        "git grep --extended-regexp 'a|b'", "git grep -n -e FOO", "git log -SFOO --oneline", "git diff --text", "git format-patch --stdout -1",
        "npm version", "npm version --json", "npm audit", "npm audit --json", "pnpm audit --prod", "npm run test -- --screenshot", "npm run script:check",
    ])("allows %s", (command) => {
        expect(() => sandbox.validateCommand(command)).not.toThrow();
    });
});

describe("arguments that name files outside the project", () => {
    it.each([
        "grep -r root /etc/passwd", "grep root /etc/pass*", "sed -n 1p /etc/passwd", "awk 1 /etc/passwd", "cut -d: -f1 /etc/passwd", "sort /etc/passwd",
        "diff in.txt ../outside.txt", "ls ..", "ls /", "find / -name x", "rg --files /etc", "grep -f/etc/passwd in.txt", "grep --file=/etc/passwd in.txt",
        "git diff --no-index /etc/passwd in.txt", "grep x ~/.ssh/config", "grep x $HOME/.ssh/config", `grep x "$HOME/.ssh/config"`,
        "cat link.txt", "grep x link.txt", "cat {/etc/passwd,in.txt}", "cat --x=/etc/passwd", "cat /no/such/file",
    ])("refuses %s", (command) => {
        expect(() => sandbox.validateCommand(command)).toThrowError(/outside the project root|shell expansion|Brace expansion/);
    });
});

describe("everyday commands still work", () => {
    it.each([
        "env", "env | grep NODE", "env 2>&1 | sort", "printenv PATH",
        "NODE_ENV=test CI=1 npm test", "MY_APP_PORT=4000 node server.js", "PYTHONUNBUFFERED=1 python3 app.py", "/usr/bin/git status", "./node_modules/.bin/vitest run",
        "node app.js -e production -p 3000", "node --test", "node --test src", "node --version", "node -v", "node --check app.js",
        "node --max-old-space-size=4096 app.js", "node --enable-source-maps dist/x.js --config prod",
        "python3 app.py -c conf.ini", "python3 -m pytest -q tests", "python -m unittest", "python3 --version", "python3 -u app.py",
        "npm run build -- --watch", "pnpm test 2>&1 | tail -50", "bun run build", "go test ./...", "go run ./cmd/x", "cargo test", "make build CC=clang", "make -j4",
        "sort -k2 -n in.txt", "sort -t: -k1 in.txt | uniq -c", "sort --check in.txt", "uniq -f 1 in.txt", "uniq in.txt 2>&1",
        "sed '/foo/d' in.txt", "sed -n '/start/,/end/p' in.txt", "awk '/foo/ {print $1}' in.txt", "awk -F/ '{print $NF}' in.txt", "awk '$1 ~ /x/' in.txt",
        "grep -r '/api/v1' src", "grep 'price$' in.txt", "grep -E 'a{1,3}' in.txt", "cut -d/ -f2 in.txt", "jq '.a | {b, c}' in.txt",
        "find . -name '*.{ts,js}'", "ls src/*", "ls src", "ls 2>/dev/null", "cat 'my file.txt'", "cat my\\ file.txt", "cat src/../in.txt",
        "git diff HEAD~1 -- src", "git log main..dev", "git show HEAD:in.txt", "echo ~ $HOME",
    ])("allows %s", (command) => {
        expect(sandbox.validateCommand(command)).toBe(command);
    });
});

it("decides quickly on adversarial input", () => {
    const started = Date.now();
    for (const cmd of ["node", "python3", "uniq", "sort", "make"]) {
        for (const filler of ["-".repeat(5000), "- ".repeat(5000), "-a ".repeat(5000), "{".repeat(5000)]) {
            try {
                sandbox.validateCommand(`${cmd} ${filler} x`);
            } catch {
                // refused is fine; hanging is not
            }
        }
    }
    expect(Date.now() - started).toBeLessThan(5000);
});

it("runs commands in a POSIX shell whatever $SHELL is, so they mean what was validated", async () => {
    const saved = process.env["SHELL"];
    process.env["SHELL"] = fs.existsSync("/bin/zsh") ? "/bin/zsh" : "/bin/bash";
    try {
        // zsh runs the command inside =(…); a POSIX shell reports a syntax error
        const result = await sandbox.exec("cat =(touch ran.txt)").catch(() => undefined);
        expect(result?.exitCode).not.toBe(0);
        expect(fs.existsSync(path.join(project, "ran.txt"))).toBe(false);
        // `$ZSH_VERSION` is set only by zsh
        expect((await sandbox.exec('echo "v=$ZSH_VERSION"')).stdout).toBe("v=\n");
    } finally {
        if (saved === undefined) delete process.env["SHELL"];
        else process.env["SHELL"] = saved;
    }
});

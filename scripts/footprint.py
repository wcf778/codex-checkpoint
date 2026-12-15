"""Run footprint.py CURRENT_MARKET [OLDER_MARKET ...] on extracted slim releases.

Install the pinned adapter dependencies first. Each arm gets its own Codex home.
"""
import json
import os
from pathlib import Path
import shutil
import statistics
import subprocess
import sys
import tempfile
import time

REPO = Path(__file__).resolve().parents[1]
CORE = "context-checkpoint"
UPSTREAM = "context-mode"
ADAPTER = Path("integrations/context-mode")
ROUNDS = 21


def sizes(root):
    files = [p for p in root.rglob("*") if p.is_file() and not p.is_symlink()]
    return dict(files=len(files), bytes=sum(p.stat().st_size for p in files),
                allocated=sum(p.stat().st_blocks * 512 for p in files))


def run(command, cwd, env, data=""):
    result = subprocess.run(command, cwd=cwd, env=env, input=data, capture_output=True,
                            text=True, check=True, timeout=60)
    if result.stderr and "context-checkpoint:" in result.stderr:
        raise RuntimeError(result.stderr)
    return result.stdout


def setup(tmp, name, package, project):
    home = tmp / name
    home.mkdir()
    store = home / "codex"
    store.mkdir()
    env = dict(PATH=os.environ["PATH"], HOME=str(home), CODEX_HOME=str(store),
               TMPDIR=str(home), LANG="en_US.UTF-8", NO_COLOR="1")
    if package is None:
        return store / "plugins/cache", env
    root = home / "market"
    dest = root / "plugins" / package.name
    shutil.copytree(package, dest, ignore=shutil.ignore_patterns("node_modules"))
    catalog = root / ".agents/plugins/marketplace.json"
    catalog.parent.mkdir(parents=True)
    catalog.write_text(json.dumps(dict(name="fixture", plugins=[dict(name=package.name,
        source=dict(source="local",path="./plugins/"+package.name),
        policy=dict(installation="AVAILABLE",authentication="ON_INSTALL"),category="Productivity")])))
    run(["codex","plugin","marketplace","add",str(root)],project,env)
    run(["codex","plugin","add",package.name+"@fixture"],project,env)
    plugin, = (store / "plugins/cache/fixture" / package.name).iterdir()
    env["PLUGIN_ROOT"] = str(plugin)
    env["PLUGIN_DATA"] = str(store / "plugin-data" / package.name)
    return plugin,env


def probe(env, project, event):
    # Separate process so instrumentation never enters the timing samples.
    code = """
    const proc = require('node:child_process'), spawn = proc.spawnSync;
    let calls = 0;
    proc.spawnSync = (bin, args, opts) => {
        if (require('node:path').basename(bin) === 'git' && args[0] === 'rev-parse') calls++;
        return spawn(bin, args, opts);
    };
    require(process.env.PLUGIN_ROOT + '/hooks/context-checkpoint.cjs').main();
    console.log(calls);
    """
    return int(run(["node", "-e", code], project, env, json.dumps(event)))


def measure(market, tmp, older=()):
    project = tmp / "project"
    subprocess.run(["git","init","-q",project],check=True)
    transcript = tmp / "sample.jsonl"
    transcript.write_text('{"turn":1}\n')
    event = dict(session_id="sample",turn_id="turn",cwd=str(project),hook_event_name="UserPromptSubmit",
                 transcript_path=str(transcript),prompt="Summarize the current task.")
    slim = market / "plugins" / CORE
    cm = REPO / "plugins" / CORE / ADAPTER / "node_modules" / UPSTREAM
    if json.loads((cm / "package.json").read_text())["version"] != "2.2.20":
        raise RuntimeError("Use the pinned Context Mode package")
    configs = {"native":None,"slim":slim,"context-mode":cm,"slim+adapter":slim}
    for previous in older:
        package = previous / "plugins" / CORE
        version = json.loads((package / ".codex-plugin/plugin.json").read_text())["version"]
        if not version.replace(".", "").isdigit():
            raise ValueError("Expected a numbered release")
        configs["slim-"+version] = package
    arms = {name:setup(tmp,name,pkg,project) for name,pkg in configs.items()}
    # Optional dependencies belong to the adapter installation only.
    subprocess.run(["npm","ci","--ignore-scripts","--no-audit","--no-fund"],
                   cwd=arms["slim+adapter"][0] / ADAPTER,check=True,stdout=subprocess.DEVNULL)
    stats = {name:sizes(root) for name,(root,env) in arms.items()}
    for name,(root,env) in arms.items():
        if name=="native":
            continue
        meta = json.loads((root / ".codex-plugin/plugin.json").read_text())
        hooks = json.loads((root / meta.get("hooks","hooks/hooks.json")).read_text())
        stats[name].update(version=meta["version"],hooks=list(hooks["hooks"]),
                           mcp=int("mcpServers" in meta))
    for name, (root, env) in arms.items():
        if name.startswith("slim"):
            stats[name]["idle_git_rev_parse"] = probe(env, project, event)
    times = {k:[] for k in arms if k!="native"}
    order = list(times)
    for i in range(ROUNDS+1):
        for name in order[i%len(order):] + order[:i%len(order)]:
            root,env = arms[name]
            args = (["node",str(root / "hook.mjs"),"--agent","codex"] if name==UPSTREAM else
                    ["node","-e","require(require('node:path').join(process.env.PLUGIN_ROOT,'hooks','context-checkpoint.cjs')).main()"])
            event["turn_id"] = "turn-"+str(i)
            start = time.monotonic()
            run(args,project,env,json.dumps(event))
            if i:
                times[name].append(round((time.monotonic()-start)*1000,2))
    for name,samples in times.items():
        stats[name].update(samples_ms=samples,median_ms=statistics.median(samples))
    stats["measurement"] = dict(rounds=ROUNDS, warmups=1, platform=sys.platform,
                                node=run(["node","--version"],project,arms["native"][1]).strip(),
                                codex=run(["codex","--version"],project,arms["native"][1]).strip(),
                                event="UserPromptSubmit", pending=False, automatic_summary=False)
    return stats


if __name__=="__main__":
    with tempfile.TemporaryDirectory() as folder:
        print(json.dumps(measure(Path(sys.argv[1]).resolve(), Path(folder).resolve(),
                                 [Path(p).resolve() for p in sys.argv[2:]]),indent=2))

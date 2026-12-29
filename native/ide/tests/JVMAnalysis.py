#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
"""Exercise the real editor compiler over its native process protocol."""
import argparse
import base64
import json
import os
from pathlib import Path
import shutil
import statistics
import subprocess
import tempfile
import zipfile


ROOT = Path(__file__).resolve().parents[1]


def encode(value):
    return base64.b64encode(value.encode()).decode()


def cursor(text, word):
    return len(text[:text.index(word) + len(word)].encode("utf-16-le")) // 2


class Compiler:
    def __init__(self, workspace, kotlin=False, dependencies=()):
        self.workspace = workspace
        self.sources = {}
        tools = workspace / "tools"
        tools.mkdir(parents=True)
        classpath = [str(tools)]
        runtime = list(map(str, dependencies))
        if kotlin:
            lib = Path(shutil.which("kotlinc")).resolve().parents[1] / "lib"
            classpath.append(str(lib / "*"))
            runtime.extend(map(str,lib.glob("kotlin-stdlib*.jar")))
            subprocess.run(["javac", "-proc:none", "-cp", classpath[-1], "-d", tools,
                            ROOT / "ImpulseKotlin.java"], check=True)
        (workspace / "classpath.txt").write_text(os.pathsep.join(runtime),encoding="utf-8")
        self.proc = subprocess.Popen(["java","--add-modules","jdk.compiler","-Xmx768m","-Dfile.encoding=UTF-8",
                                      "-cp",os.pathsep.join(classpath),ROOT / "ImpulseAnalysis.java",workspace],
                                     cwd=workspace,stdin=subprocess.PIPE,stdout=subprocess.PIPE,encoding="utf-8")

    def request(self, action, path, changes=None, word="", candidate=""):
        changes = changes or {}
        self.sources.update(changes)
        offset = cursor(self.sources[path],word) if word else 0
        print(action,encode(path),offset,len(changes),encode(candidate),sep="\t",file=self.proc.stdin)
        for key,text in changes.items():
            print(encode(key),encode(text),sep="\t",file=self.proc.stdin)
        self.proc.stdin.flush()
        line = self.proc.stdout.readline()
        assert line, self.proc.poll()
        result = json.loads(line)
        assert "error" not in result, result
        return result

    def close(self):
        self.proc.stdin.close()
        self.proc.stdout.close()
        assert self.proc.wait(timeout=15) == 0


def java_test(base):
    classes=base / "classes"
    source=base / "Widget.java"
    source.write_text('package sample; public class Widget {\n'
                      '  public String display(int number){ return "" + number; }\n'
                      '  public String display(String text){ return text; }\n}', encoding='utf-8')
    jar=base / "deps" / ("a"*40) / "sample-1.0.jar"
    jar.parent.mkdir(parents=True)
    subprocess.run(["javac","-proc:none","-d",classes,source],check=True)
    subprocess.run(["jar","--create","--file",jar,"-C",classes,"."],check=True)
    c=Compiler(base / "java",dependencies=[jar])
    a,b,u = "src/demo/Api.java","src/demo/Feature.java","src/other/Utility.java"
    api = 'package demo; public class Api { public static String version() { return "1"; } }'
    src = ('package demo;\nimport java.time.Duration;\nimport java.util.List;\n'
           'class Feature { String message(List<String> values){ return Api.version() + values.get(0).strip(); }}')
    utility = 'package other; public class Utility { public static int count(){return 3;} }'
    initial = c.request('analyze',b,{a:api,b:src,u:utility})
    assert initial["checked"]==3 and len(initial["diagnostics"])==1, initial
    assert initial["diagnostics"][0]["code"]=="unused.import", initial
    assert initial["optimizations"][0]["text"]=="import java.util.List;", initial
    reply = c.request('complete',b,word='strip')
    assert reply["receiver"]=="String" and any(d["label"]=="stripLeading" for d in reply["items"]),reply
    hint = c.request('complete',b,word='values.get(')["signature"]
    assert hint["name"]=="get" and hint["type"]=="String" and hint["parameters"][0]["type"]=="int",hint
    reply = c.request('definition',b,word='version')
    assert reply["definition"]["path"]==a and reply["definition"]["start"]==api.index("version"),reply
    lib = c.request('definition',b,word='strip')["definition"]
    assert lib["owner"]=="java.lang.String" and "strip" in lib["source"],lib["owner"]
    selected='package demo; class Feature { String select(String text) { return text.substring(1, 3); } }'
    overloaded=c.request('definition',b,{b:selected},word='substring')["definition"]
    line=overloaded["source"][overloaded["start"]:][:100]
    assert line.startswith("substring(int,int)" if overloaded["api"] else "substring(int beginIndex, int endIndex)"),line
    hint=c.request("complete",b,word='substring(1,')["signature"]
    assert len(hint["parameters"])==2 and "candidate" not in hint["documentation"],hint
    hint=c.request("complete",b,{b:selected.replace("1, 3","1, ")},word='substring(1,')["signature"]
    assert len(hint["parameters"])==2 and hint["type"]=="String",hint
    ctor='package demo; class Feature { StringBuilder sb = new StringBuilder(32); }'
    hint=c.request("complete",b,{b:ctor},word='new StringBuilder(')["signature"]
    assert hint["name"]=="StringBuilder" and hint["parameters"][0]["type"]=="int",hint
    external='package demo; class Feature { String select(sample.Widget w) { return w.display("hi"); } }'
    apiOnly=c.request('definition',b,{b:external},word='display')["definition"]
    assert apiOnly["api"] and apiOnly["source"][apiOnly["start"]:].startswith("display(java.lang.String)"),apiOnly
    # Gradle places companion sources under a sibling artifact digest.
    archive=jar.parent.parent / ("b"*40) / "sample-1.0-sources.jar"
    archive.parent.mkdir()
    archive.write_bytes(b"malformed artifact")
    assert c.request('definition',b,word='display')["definition"]["api"]
    with zipfile.ZipFile(archive,"w") as z:
        z.write(source,"sample/Widget.java")
    selected=c.request('definition',b,word='display')["definition"]
    assert not selected["api"] and selected["source"][selected["start"]:].startswith("display(String text)"),selected
    c.request('analyze',b,{b:src})
    broken = api.replace("version()", "version(int major)")
    crossed = c.request('analyze',a,{a:broken})
    assert crossed["checked"]==2 and any(d["severity"]=="error" and d["path"]==b for d in crossed["diagnostics"]),crossed
    good=c.request('analyze',b,{a:api,b:src.replace("import java.time.Duration;\n","")})
    assert not good["diagnostics"],good
    changed=c.request('analyze',u,{u:utility.replace("return 3","return 4")})
    assert changed["checked"]==1 and not changed["diagnostics"],changed
    trailing=c.request('complete',b,{b:src.replace("strip()", "")},word="values.get(0).")
    assert trailing.get("receiver")=="String" and any(x["label"]=="substring" for x in trailing["items"]),trailing
    missing=('package demo;\nclass Feature { Utility value; ArrayList<String> list; }')
    errors=c.request('analyze',b,{b:missing})
    imports=[f["title"] for d in errors["diagnostics"] for f in d.get("fixes",[])]
    assert "Import other.Utility" in imports and "Import java.util.ArrayList" in imports,errors
    fixed=missing.replace("class Feature","import other.Utility;\nimport java.util.ArrayList;\nclass Feature")
    rejected=c.request("preview",b,candidate=missing)
    assert not rejected["accepted"], rejected
    preview=c.request("preview",b,candidate=fixed)
    assert preview["accepted"],preview
    restored=c.request("analyze",b)
    assert restored["diagnostics"]==errors["diagnostics"],restored
    semicolon=c.request("analyze",b,{b:"package demo;\nclass Feature { int n = 2 }"})
    assert any(f["text"]==";" for d in semicolon["diagnostics"] for f in d["fixes"]),semicolon
    commented='/*\npackage fake;\nimport other.Utility;\n*/\npackage demo;\nclass Feature { Utility x; }'
    suggestion=c.request('analyze',b,{b:commented})
    fix=next(f for d in suggestion["diagnostics"] for f in d["fixes"] if f["title"]=="Import other.Utility")
    assert fix["start"]==cursor(commented,"package demo;"),fix
    fixture=commented[:fix["start"]]+fix["text"]+commented[fix["end"]:]
    assert c.request("preview",b,candidate=fixture)["accepted"]
    assert (c.workspace / "src" / a).read_text()==api
    c.close()
    print(f'javac · {initial["ms"]} ms cold · {changed["ms"]} ms one-file · {crossed["ms"]} ms transitive · imports, completion, preview and {"API" if lib["api"] else "JDK source"} PASS')


def kotlin_test(base):
    c=Compiler(base / "kotlin",kotlin=True)
    a,b,u="src/demo/Box.kt","src/demo/Feature.kt","src/other/Utility.java"
    box='package demo\ndata class Box(val title: String) { fun repeatTitle(times: Int): String = title.repeat(times) }'
    src='package demo\nimport java.time.Duration\nfun show(box: Box): String = box.repeatTitle(3)'
    utility='package other; public class Utility { public static String count(){ return "3"; } }'
    initial=c.request("analyze",b,{a:box,b:src,u:utility})
    assert initial["checked"]==3 and len(initial["diagnostics"])==1,initial
    assert initial["diagnostics"][0]["code"]=="unused.import",initial
    assert initial["optimizations"][0]["text"]=="",initial
    reply=c.request("complete",b,word="repeatTitle")
    assert reply["receiver"]=="demo.Box" and any(i["label"]=="repeatTitle" and not i["fields"] for i in reply["items"]),reply
    hint=c.request("complete",b,word="box.repeatTitle(")["signature"]
    assert hint["name"]=="repeatTitle" and hint["parameters"]==[{"name":"times","type":"Int"}] and hint["type"]=="String",hint
    hint=c.request("complete",b,{b:src.replace("(3)","(times = 4)")},word="times =")["signature"]
    assert hint["active"]==0,hint
    hint=c.request("complete",b,{b:src.replace("(3)","()")},word="box.repeatTitle(")["signature"]
    assert hint["name"]=="repeatTitle" and hint["parameters"][0]["type"]=="Int",hint
    c.request("analyze",b,{b:src})
    where=c.request("definition",b,word="repeatTitle")
    assert where["definition"]["path"]==a and where["definition"]["start"]==box.index("repeatTitle"),where
    broken=c.request("analyze",b,{b:src.replace("repeatTitle(3)","repeatTitle(false)")})
    assert any(d["severity"]=="error" and d["path"]==b for d in broken["diagnostics"]),broken
    missing='package demo\nfun show(): String = Utility.count()'
    issue=c.request("analyze",b,{b:missing})
    assert any(f["title"]=="Import other.Utility" for d in issue["diagnostics"] for f in d.get("fixes",[])),issue
    fixed=missing.replace("fun show","import other.Utility\nfun show")
    preview=c.request("preview",b,candidate=fixed)
    assert preview["accepted"],preview
    restored=c.request("analyze",b)
    assert not restored["diagnostics"]==[],restored
    trailing=c.request('complete',b,{b:src.replace('repeatTitle(3)','')},word="box.")
    assert any(i["label"]=="repeatTitle" for i in trailing["items"]),trailing
    raw='package demo\nimport java.time.Duration\nval example = """\nimport java.sql.Time\nclass Fake\n"""'
    notes=c.request("analyze",b,{b:raw})
    assert len(notes["diagnostics"])==1 and notes["optimizations"][0]["end"]==cursor(raw,"java.time.Duration"),notes
    actual=utility.replace("public class Utility {","public class Utility { Box item;")
    java=c.request("analyze",u,{u:actual})
    fix=next(f for d in java["diagnostics"] for f in d.get("fixes",[]) if f["title"]=="Import demo.Box")
    candidate=actual[:fix["start"]]+fix["text"]+actual[fix["end"]:]
    assert c.request("preview",u,candidate=candidate)["accepted"]
    c.close()
    print(f'K2 · {initial["ms"]} ms cold · {broken["ms"]} ms warm · {reply["ms"]} ms typed completion · mixed Java imports, navigation, preview PASS')


def scale_test(base):
    # Report the time spent inside the warm worker, not startup, transport
    # or editor rendering time. Count checked units so a speedup cannot hide
    # skipped consumers or unintentional project-wide work on incomplete code.
    c=Compiler(base / "scale")
    files={f"example/Node{i}.java":
           f'package example; public final class Node{i} {{ public static String title(){{ return "Node {i}"; }} }}'
           for i in range(1024)}
    a,b,d="example/Node0.java","example/Node1.java","example/Node2.java"
    files[b]=files[b].replace('"Node 1"','Node0.title()')
    files[d]=files[d].replace('"Node 2"','Node1.title().strip()')
    initial=c.request("analyze",d,files)
    assert initial["checked"]==len(files) and not initial["diagnostics"],initial
    times=[]
    for n in range(20):
        word=["","s","st","str","stri"][n%5]
        source=files[d].replace("strip()", word)
        result=c.request("complete",d,{d:source},word="Node1.title()."+word)
        assert result["checked"]==1 and result.get("receiver")=="String",result
        assert any(item["label"]=="strip" for item in result["items"]),result
        times.append(result["ms"])
    restored=c.request("analyze",d,{d:files[d]})
    assert restored["checked"]==1 and not restored["diagnostics"],restored
    definition=c.request("definition",d,word="Node1.title")
    assert definition["definition"]["path"]==b and definition["definition"]["start"]==files[b].index("title"),definition
    broken=c.request("analyze",a,{a:files[a].replace("title()", "title(int code)")})
    assert broken["checked"]==3 and any(x["path"]==b for x in broken["diagnostics"]),broken
    repaired=c.request("analyze",a,{a:files[a]})
    assert repaired["checked"]==3 and not repaired["diagnostics"],repaired
    c.close()
    print(f'javac · {len(files)} sources · {initial["ms"]} ms seed · '
          f'{len(times)} incomplete member edits p50 {statistics.median(times):.1f} ms · p95 {sorted(times)[18]:.1f} ms · '
          f'two-hop errors {broken["ms"]} ms + repair {repaired["ms"]} ms · targeted navigation {definition["ms"]} ms PASS')


if __name__=="__main__":
    parser=argparse.ArgumentParser()
    parser.add_argument("--java-only",action="store_true")
    parser.add_argument("--kotlin-only",action="store_true")
    parser.add_argument("--scale-only",action="store_true")
    args=parser.parse_args()
    with tempfile.TemporaryDirectory(prefix="Impulse editor ") as scratch:
        if not args.kotlin_only and not args.scale_only: java_test(Path(scratch))
        if not args.java_only and not args.scale_only: kotlin_test(Path(scratch))
        if not args.kotlin_only and not args.java_only: scale_test(Path(scratch))

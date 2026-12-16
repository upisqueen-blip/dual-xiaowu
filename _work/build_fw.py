"""在干净环境中跑 ninja 构建 ESP32-S3 固件。

踩坑记录：
- MSYSTEM / MINGW_PREFIX / MSYS* 会让 IDF 的 cmake 校验拒绝配置，必须剔除；
  用 `env -u` 在 Git Bash 里会被吞掉，所以这里用 Python 构造 env。
- 本机装了两套 IDF：5.5.2 在 C:\\Users\\upisq\\esp，5.5.4 在 E:\\Espressif。
  同一个 build/ 目录先后用两套 IDF 构建，bootloader 子工程的 CMake 缓存里
  记着旧的源码目录，会直接报 "does not match the source ... used to generate
  cache"。所以这里统一从 IDF_PATH（或自动探测的最新版本）取一套，并把该套
  对应的工具链、ninja、cmake、python 全部前置到 PATH。
- IDF_MAINTAINER=1 跳过工具链版本校验。
"""
import glob
import os
import re
import subprocess
import sys

# 已安装的 IDF 根目录（每个下面放 v5.5.x/esp-idf）与其配套工具目录
IDF_BASES = [
    (r"E:\Espressif\.espressif", r"C:\Espressif"),
    (r"C:\Users\upisq\esp", r"C:\Users\upisq\.espressif"),
]
FALLBACK_TOOL_BASES = [r"C:\Espressif", r"C:\Users\upisq\.espressif"]


def _ver(path):
    m = re.search(r"(\d+)[._](\d+)[._](\d+)", os.path.basename(path))
    return tuple(int(x) for x in m.groups()) if m else (0, 0, 0)


def _latest(parent, pattern):
    if not os.path.isdir(parent):
        return None
    items = [p for p in glob.glob(os.path.join(parent, pattern)) if os.path.isdir(p)]
    return max(items, key=_ver) if items else None


def pick_idf():
    env_idf = os.environ.get("IDF_PATH", "")
    if env_idf and os.path.isfile(os.path.join(env_idf, "tools", "idf.py")):
        for base, tools in IDF_BASES:
            if os.path.normcase(env_idf).startswith(os.path.normcase(base)):
                return env_idf, tools
        return env_idf, FALLBACK_TOOL_BASES[0]

    found = []
    for base, tools in IDF_BASES:
        for p in glob.glob(os.path.join(base, "v5.5.*")):
            idf = os.path.join(p, "esp-idf")
            if os.path.isfile(os.path.join(idf, "tools", "idf.py")):
                found.append((_ver(p), idf, tools))
    if not found:
        raise SystemExit("[build] 未找到可用的 ESP-IDF（检查 IDF_BASES）")
    found.sort(key=lambda x: x[0])
    return found[-1][1], found[-1][2]


def tool_dirs(base):
    """返回 (paths_to_prepend) —— 工具链 / ninja / cmake / python。"""
    out = []
    tc = _latest(os.path.join(base, "tools", "xtensa-esp-elf"), "*")
    if tc:
        out.append(os.path.join(tc, "xtensa-esp-elf", "bin"))
    nj = _latest(os.path.join(base, "tools", "ninja"), "*")
    if nj:
        out.append(nj)
    cm = _latest(os.path.join(base, "tools", "cmake"), "*")
    if cm:
        out.append(os.path.join(cm, "bin"))
    py = _latest(os.path.join(base, "tools", "python"), "*")
    if py:
        out.append(os.path.join(py, "venv", "Scripts"))
    pyenv = _latest(os.path.join(base, "python_env"), "*")
    if pyenv:
        out.append(os.path.join(pyenv, "Scripts"))
    return out


IDF, TOOL_BASE = pick_idf()

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BUILD_ROOT = os.path.join(ROOT, "firmware", "s3", "build")

DROP_PREFIXES = ("MSYSTEM", "MINGW", "MSYS", "CYGWIN")
env = {k: v for k, v in os.environ.items() if not k.upper().startswith(DROP_PREFIXES)}
env["IDF_PATH"] = IDF
env["IDF_MAINTAINER"] = "1"

paths = tool_dirs(TOOL_BASE)
for other in FALLBACK_TOOL_BASES:
    if os.path.normcase(other) != os.path.normcase(TOOL_BASE):
        paths += tool_dirs(other)
env["PATH"] = os.pathsep.join([p for p in paths if os.path.isdir(p)] + [env.get("PATH", "")])

NINJA = next(
    (os.path.join(p, "ninja.exe") for p in paths if os.path.isfile(os.path.join(p, "ninja.exe"))),
    "ninja",
)

target = sys.argv[1] if len(sys.argv) > 1 else ""
cmd = [NINJA] + ([target] if target else [])

print("[build] IDF   =", IDF)
print("[build] tools =", TOOL_BASE)
print("[build] cwd   =", BUILD_ROOT)
print("[build] cmd   =", " ".join(cmd))
sys.stdout.flush()
rc = subprocess.run(
    cmd, cwd=BUILD_ROOT, env=env, stdin=subprocess.DEVNULL
).returncode
print("[build] exit =", rc)
sys.exit(rc)

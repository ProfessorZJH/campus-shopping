"""Optional psutil wrapper with standard-library fallbacks for CI environments without psutil."""
from __future__ import annotations

import ctypes
from ctypes import wintypes
import os
from pathlib import Path
import sys
import time
from typing import Any

try:
    import psutil  # type: ignore[import-not-found]
except ImportError:  # pragma: no cover - verified on CI without psutil and via unit tests
    psutil = None  # type: ignore[assignment]

try:
    import resource
except ImportError:  # pragma: no cover - unavailable on Windows
    resource = None  # type: ignore[assignment]

_BYTES_PER_MB = 1024.0 * 1024.0


def _read_proc_meminfo_bytes() -> tuple[int, int] | None:
    meminfo = Path("/proc/meminfo")
    if not meminfo.is_file():
        return None
    values_kb: dict[str, int] = {}
    try:
        for line in meminfo.read_text(encoding="utf-8", errors="replace").splitlines():
            if ":" not in line:
                continue
            key, rest = line.split(":", 1)
            parts = rest.strip().split()
            if parts and parts[0].isdigit():
                values_kb[key.strip()] = int(parts[0])
    except OSError:
        return None
    total_kb = values_kb.get("MemTotal", 0)
    if total_kb <= 0:
        return None
    if "MemAvailable" in values_kb:
        avail_kb = values_kb["MemAvailable"]
    else:
        avail_kb = values_kb.get("MemFree", 0) + values_kb.get("Buffers", 0) + values_kb.get("Cached", 0)
    return total_kb * 1024, max(0, avail_kb) * 1024


def _windows_virtual_memory_bytes() -> tuple[int, int] | None:
    if os.name != "nt":
        return None

    class _MemoryStatusEx(ctypes.Structure):
        _fields_ = [
            ("dwLength", ctypes.c_ulong),
            ("dwMemoryLoad", ctypes.c_ulong),
            ("ullTotalPhys", ctypes.c_ulonglong),
            ("ullAvailPhys", ctypes.c_ulonglong),
            ("ullTotalPageFile", ctypes.c_ulonglong),
            ("ullAvailPageFile", ctypes.c_ulonglong),
            ("ullTotalVirtual", ctypes.c_ulonglong),
            ("ullAvailVirtual", ctypes.c_ulonglong),
            ("sullAvailExtendedVirtual", ctypes.c_ulonglong),
        ]

    status = _MemoryStatusEx()
    status.dwLength = ctypes.sizeof(_MemoryStatusEx)
    try:
        if ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(status)):  # type: ignore[attr-defined]
            return int(status.ullTotalPhys), int(status.ullAvailPhys)
    except Exception:  # noqa: BLE001
        return None
    return None


def virtual_memory_bytes() -> tuple[int, int]:
    """Return host `(total_bytes, available_bytes)` using psutil or OS stdlib fallbacks."""
    if psutil is not None:
        vm = psutil.virtual_memory()
        return int(vm.total), int(vm.available)

    proc_mem = _read_proc_meminfo_bytes()
    if proc_mem is not None:
        return proc_mem

    win_mem = _windows_virtual_memory_bytes()
    if win_mem is not None:
        return win_mem

    if hasattr(os, "sysconf"):
        try:
            page_size = int(os.sysconf("SC_PAGE_SIZE"))
            total_pages = int(os.sysconf("SC_PHYS_PAGES"))
            total_bytes = max(0, page_size * total_pages)
            try:
                avail_pages = int(os.sysconf("SC_AVPHYS_PAGES"))
                avail_bytes = max(0, page_size * avail_pages)
            except (ValueError, OSError):
                avail_bytes = total_bytes
            if total_bytes > 0:
                return total_bytes, avail_bytes
        except (ValueError, OSError):
            pass

    return 0, 0


def cpu_counts() -> tuple[int | None, int | None]:
    """Return `(logical_cores, physical_cores)` without requiring psutil."""
    if psutil is not None:
        return psutil.cpu_count(logical=True), psutil.cpu_count(logical=False)
    return os.cpu_count(), None


def _read_proc_self_rss_mb() -> tuple[float, float] | None:
    status_path = Path("/proc/self/status")
    if not status_path.is_file():
        return None
    rss_kb = 0.0
    hwm_kb = 0.0
    try:
        for line in status_path.read_text(encoding="utf-8", errors="replace").splitlines():
            if line.startswith("VmRSS:"):
                parts = line.split()
                if len(parts) >= 2 and parts[1].isdigit():
                    rss_kb = float(parts[1])
            elif line.startswith("VmHWM:"):
                parts = line.split()
                if len(parts) >= 2 and parts[1].isdigit():
                    hwm_kb = float(parts[1])
    except OSError:
        return None
    if rss_kb <= 0.0 and hwm_kb <= 0.0:
        return None
    rss_mb = rss_kb / 1024.0
    peak_mb = max(rss_mb, hwm_kb / 1024.0)
    return rss_mb, peak_mb


def _windows_process_rss_mb() -> tuple[float, float] | None:
    if os.name != "nt":
        return None

    class _ProcessMemoryCounters(ctypes.Structure):
        _fields_ = [
            ("cb", ctypes.c_ulong),
            ("PageFaultCount", ctypes.c_ulong),
            ("PeakWorkingSetSize", ctypes.c_size_t),
            ("WorkingSetSize", ctypes.c_size_t),
            ("QuotaPeakPagedPoolUsage", ctypes.c_size_t),
            ("QuotaPagedPoolUsage", ctypes.c_size_t),
            ("QuotaPeakNonPagedPoolUsage", ctypes.c_size_t),
            ("QuotaNonPagedPoolUsage", ctypes.c_size_t),
            ("PagefileUsage", ctypes.c_size_t),
            ("PeakPagefileUsage", ctypes.c_size_t),
        ]

    counters = _ProcessMemoryCounters()
    counters.cb = ctypes.sizeof(_ProcessMemoryCounters)
    try:
        kernel32 = ctypes.windll.kernel32  # type: ignore[attr-defined]
        kernel32.GetCurrentProcess.restype = wintypes.HANDLE
        handle = kernel32.GetCurrentProcess()
        fn = None
        if hasattr(ctypes.windll, "psapi"):
            fn = ctypes.windll.psapi.GetProcessMemoryInfo  # type: ignore[attr-defined]
        if fn is None and hasattr(kernel32, "K32GetProcessMemoryInfo"):
            fn = kernel32.K32GetProcessMemoryInfo
        if fn is not None:
            fn.argtypes = [wintypes.HANDLE, ctypes.c_void_p, wintypes.DWORD]
            fn.restype = wintypes.BOOL
            if fn(handle, ctypes.byref(counters), counters.cb):
                rss_mb = counters.WorkingSetSize / _BYTES_PER_MB
                peak_mb = max(rss_mb, counters.PeakWorkingSetSize / _BYTES_PER_MB)
                return rss_mb, peak_mb
    except Exception:  # noqa: BLE001
        return None
    return None


def process_snapshot() -> tuple[float, float, float]:
    """Return `(rss_mb, peak_rss_mb, cpu_ms)` for the current process."""
    if psutil is not None:
        proc: Any = psutil.Process()
        mem = proc.memory_info()
        rss_mb = mem.rss / _BYTES_PER_MB
        peak_mb = getattr(mem, "peak_wset", mem.rss) / _BYTES_PER_MB
        cpu = proc.cpu_times()
        cpu_ms = (cpu.user + cpu.system) * 1000.0
        return rss_mb, max(rss_mb, peak_mb), cpu_ms

    cpu_ms = time.process_time() * 1000.0

    proc_rss = _read_proc_self_rss_mb()
    if proc_rss is not None:
        return proc_rss[0], proc_rss[1], cpu_ms

    win_rss = _windows_process_rss_mb()
    if win_rss is not None:
        return win_rss[0], win_rss[1], cpu_ms

    if resource is not None:
        try:
            maxrss = float(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss)
            divisor = _BYTES_PER_MB if sys.platform == "darwin" else 1024.0
            peak_mb = maxrss / divisor
            return peak_mb, peak_mb, cpu_ms
        except Exception:  # noqa: BLE001
            pass

    return 0.0, 0.0, cpu_ms

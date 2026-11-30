#!/usr/bin/env python3
"""Check the Linux host and unpacked Cuttlefish host tools without launching a guest."""

import argparse
import fcntl
import os
import platform
import stat
from pathlib import Path

KVM_GET_API_VERSION = 0xAE00
KVM_API_VERSION = 12


def check_kvm():
    if platform.system() != "Linux":
        return False, "Cuttlefish requires a Linux host. Run this on the intended host."

    try:
        device = Path("/dev/kvm")
        if not stat.S_ISCHR(device.stat().st_mode):
            return False, "/dev/kvm is not a character device."
        fd = os.open(device, os.O_RDWR | os.O_CLOEXEC)
        try:
            version = fcntl.ioctl(fd, KVM_GET_API_VERSION)
        finally:
            os.close(fd)
    except FileNotFoundError:
        return False, "/dev/kvm is absent. Check host KVM support and nested virtualization."
    except PermissionError:
        return False, "Cannot open /dev/kvm. Check the runtime account's KVM permissions."
    except OSError as error:
        return False, f"KVM probe failed: {error}"

    if version != KVM_API_VERSION:
        return False, f"KVM API {version} found, expected {KVM_API_VERSION}."
    return True, f"KVM API {version} accessible by the current account."


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--host-package",
        type=Path,
        required=True,
        help="directory containing bin/launch_cvd and bin/stop_cvd from cvd-host_package.tar.gz",
    )
    args = parser.parse_args()

    print(f"Host: {platform.system()} {platform.machine()}")
    kvm_ok, detail = check_kvm()
    print(f"{'PASS' if kvm_ok else 'FAIL'} KVM: {detail}")

    tools_ok = True
    for name in ("launch_cvd", "stop_cvd"):
        executable = args.host_package / "bin" / name
        available = executable.is_file() and os.access(executable, os.X_OK)
        print(f"{'PASS' if available else 'FAIL'} Host tool: {executable}")
        tools_ok = tools_ok and available

    print("Still required: boot the matching guest image and verify network isolation, handset authorization and remote desktop.")
    return 0 if kvm_ok and tools_ok else 1


if __name__ == "__main__":
    raise SystemExit(main())

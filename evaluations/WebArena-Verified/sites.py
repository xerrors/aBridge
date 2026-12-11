"""Reset isolated loopback Docker sites for a WebArena-Verified episode."""

from __future__ import annotations

import re
import subprocess
from collections.abc import Iterable, Mapping
from typing import TYPE_CHECKING

from webarena_verified.environments.container.backend.docker import DockerBackend
from webarena_verified.environments.container.manager import ContainerManager
from webarena_verified.environments.env_ctrl_client import EnvCtrlDockerClient, HttpClient
from webarena_verified.types.task import WebArenaSite

if TYPE_CHECKING:
    from webarena_verified.types.config import WebArenaVerifiedConfig


OWNERSHIP_LABEL = "org.abridge.webarena.slot-site"
LOOPBACK = "127.0.0.1"


class SiteDockerBackend(DockerBackend):
    """Publish ports on loopback and remove only containers created for this slot."""

    def __init__(self, name: str, slot: int, site: WebArenaSite) -> None:
        self.owner = f"{name}:{slot}:{site.value}"

    def managed_id(self, name: str, *, reject_foreign: bool = True) -> str | None:
        rows = subprocess.check_output(
            ["docker", "container", "ls", "--all", "--no-trunc", "--format", "{{.ID}} {{.Names}}"],
            text=True,
        )
        for row in rows.splitlines():
            container_id, existing_name = row.split(maxsplit=1)
            if existing_name != name:
                continue
            label = subprocess.check_output(
                ["docker", "container", "inspect", "--format",
                 f'{{{{index .Config.Labels "{OWNERSHIP_LABEL}"}}}}', container_id],
                text=True,
            ).strip()
            if label != self.owner:
                if reject_foreign:
                    raise ValueError(f"Container {name} belongs to another workload")
                return None
            return container_id
        return None

    def container_remove(self, *, name: str, reject_foreign: bool = True) -> None:
        if container_id := self.managed_id(name, reject_foreign=reject_foreign):
            subprocess.run(
                ["docker", "container", "rm", "--force", "--volumes", container_id],
                check=True, stdout=subprocess.DEVNULL,
            )

    def container_run(
        self,
        *,
        name: str,
        image: str,
        port_mappings: dict[int, int],
        volume_mappings: dict[str, str],
        env_vars: dict[str, str] | None = None,
    ) -> None:
        if volume_mappings:
            raise ValueError("The isolated runner requires a fresh site without external volumes")
        command = ["docker", "container", "run", "--detach", "--name", name,
                   "--label", f"{OWNERSHIP_LABEL}={self.owner}"]
        for host_port, container_port in port_mappings.items():
            command.extend(["--publish", f"{LOOPBACK}:{host_port}:{container_port}"])
        for key, value in (env_vars or {}).items():
            command.extend(["--env", f"{key}={value}"])
        subprocess.run([*command, image], check=True, stdout=subprocess.DEVNULL)


def _container_name(options: Mapping[str, object]) -> str:
    name = options["container_name"]
    if not isinstance(name, str) or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]*", name):
        raise ValueError("Invalid Docker container name")
    return name


def cleanup_sites(slot_index: int, site_options: Mapping[str, Mapping[str, object]]) -> None:
    """Release the caller's site containers while it still owns the slot."""

    for site, options in site_options.items():
        name = _container_name(options)
        SiteDockerBackend(name, slot_index, WebArenaSite(site)).container_remove(
            name=name, reject_foreign=False
        )


def reset_sites(
    slot_index: int,
    environment_config: WebArenaVerifiedConfig,
    sites: Iterable[WebArenaSite | str],
    site_options: Mapping[str, Mapping[str, object]],
) -> None:
    """Recreate the sites touched by one task while the caller owns the slot."""

    if type(slot_index) is not int or slot_index < 0:
        raise ValueError("Slot index must be a nonnegative integer")

    plans = []
    names = set()
    ports = set()
    for site in dict.fromkeys(WebArenaSite(value) for value in sites):
        environment = environment_config.environments[site]
        options = site_options[site.value]
        name = _container_name(options)
        port, control_port = options["port"], options["env_ctrl_port"]
        if type(port) is not int or type(control_port) is not int or not (
            1 <= port <= 65535 and 1 <= control_port <= 65535 and port != control_port
        ):
            raise ValueError(f"Site and env-ctrl need different valid ports for {site.value}")
        if name in names or ports & {port, control_port}:
            raise ValueError("Task sites must use distinct container names and ports")
        names.add(name)
        ports.update((port, control_port))

        site_url = f"http://{LOOPBACK}:{port}"
        if (environment.active_url or "").rstrip("/") != site_url:
            raise ValueError(f"Active URL for {site.value} must match its loopback site port")
        backend = SiteDockerBackend(name, slot_index, site)
        manager = ContainerManager(site=site, config=environment.container, backend=backend, hostname=LOOPBACK)
        if manager.config.setup is not None or manager.config.data_dir_mount is not None:
            raise ValueError(f"{site.value} needs external data that this runner cannot reset")
        manager.container_name = name
        plans.append((site, port, control_port, site_url, manager, backend))

    for _, _, _, _, manager, backend in plans:
        backend.managed_id(manager.container_name)

    for site, port, control_port, site_url, manager, _ in plans:
        result = manager.start(port=port, env_ctrl_port=control_port, timeout=600)
        init = EnvCtrlDockerClient.create(result.container_name, timeout=300).init(base_url=site_url)
        if not init.success:
            raise RuntimeError(f"Could not initialize {site.value}: {init.message}")
        health = HttpClient(base_url=result.env_ctrl_url, timeout=300).wait_until_ready(timeout=300)
        if not health.get("success"):
            raise RuntimeError(f"{site.value} did not become ready: {health.get('message')}")

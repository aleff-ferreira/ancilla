# Local voice services

Run `python3 prepare.py --model-root /mnt/ai/models --library-dir /path/to/cuda/lib --output /tmp/ancilla-voice-stage` inside WSL. Use the root containing the models and runtimes listed in the templates. The script validates both worker binaries and weights before staging files.

Copy the generated Python router and JSON profile into `~/.local/share/ancilla-voice/` and the two user units into `~/.config/systemd/user/`. Run `systemctl --user daemon-reload` and start the two services. The conversation service uses CPU. Named jobs share one GPU slot. Each worker exposes its phase and queue depth through its loopback health endpoint.

The optional Windows sign-in launcher reads `model-volume.json` beside the script. Supply the WSL distribution in `distro`, the ext4 filesystem identifier in `uuid`, the Linux mount point in `mount`, the absolute Windows VHD path in `disk`, and the name of the existing attachment task in `attachTask`. It validates the task and the mounted filesystem before starting the user services.

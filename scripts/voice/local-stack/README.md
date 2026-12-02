# Local voice services

Inside WSL, run `python3 prepare.py --model-root /mnt/ai/models --library-dir /path/to/cuda/lib --output /tmp/ancilla-voice-stage`. Copy the staged router and JSON profiles into `~/.local/share/ancilla-voice/`. The conversation model uses the CPU. Named jobs share one GPU slot and expose their status on loopback.

The Windows desktop starts these workers when you open Ancilla and stops them when you close its main window. The model volume configuration lives in `%LOCALAPPDATA%\AncillaVoiceModels\model-volume.json`. Set `distro` to the WSL distribution, `uuid` to the ext4 filesystem identifier, `mount` to its Linux mount point, `disk` to the absolute Windows VHD path and `attachTask` to the existing on-demand volume attachment task.

The launcher verifies the attachment command and the mounted filesystem. Existing installations can use their saved conversation-model arguments from `ancilla-local-talker.service`. The desktop launches the model processes directly as the WSL user.

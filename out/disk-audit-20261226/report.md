# Additional relocation decision — December 26, 2026

Select the 4,539 exact historical provider-context Markdown snapshots in [manifest.json](./manifest.json), totaling 5.250 GiB allocated. These are under `/Users/archerclawdington/Projects/ERVP/.veneer/provider-context/`. Keep each conversation’s newest snapshot and all files modified within 48 hours. Selected files were regular local files absent from a system-wide lsof snapshot; no proposed destination exists.

Internal free space measured 25.140 GiB. Expected after relocation: approximately 30.39 GiB, subject to concurrent writes and APFS accounting. External VeneerData has approximately 1.2 TiB available.

Relocate only these individual files to the manifest’s fresh `/Volumes/VeneerData/Veneer/manual-relocation-20261226/provider-context/` namespace. Immediately before moving, recheck size, modification time, inode and open-file status. Copy preserving permissions and timestamps, verify SHA-256 equality, then replace the original with a symlink. Skip changed or open files; never overwrite an existing destination. Keep active parent directories intact. Read back through each original path and remeasure disk space afterward. This is a reviewed shortlist, not an executed relocation or a writer lock.

The nightly sweep’s six existing-destination conflicts (anna, build1118, build1240, cs-recount, finn, icon-asp-20261028) total approximately 0.22 GiB and cannot meet the target. Do not merge or overwrite those destinations. No backups, credentials, databases, browser profiles, source repositories, or business evidence are selected for deletion. Preserve every selected snapshot on the SSD.

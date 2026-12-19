---
'@mastra/mysql': patch
---

Added an index for workflow status lookups on MySQL so listing runs by status no longer scans every snapshot of a workflow.

# Prompt Template Execution Rules

1. **The prompt template is the authority** — follow its instructions directly and maintain control of the workflow.
2. **NEVER delegate a `/command` or prompt template itself** to an agent — only delegate sub-tasks.
3. Run bash commands or delegate to specialists according to what the prompt specifies; if unspecified, follow normal delegation rules (prompt instructions override
   them on conflict).

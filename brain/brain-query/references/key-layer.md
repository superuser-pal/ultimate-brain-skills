# "Show my key layer"

The key layer is the small part of the brain that every context pack and Claude Desktop start from: the user's rules, the memories that hold everywhere, the current Areas and projects, and the people on them. New material never enters it by itself.

1. `brain recall --key-layer --brain <brain> --json`, in the brain repo. Show it **whole**, in its order: the rules, the memories, the Areas, the projects, the people. Say how many are `withheld`, never which.
2. **Then what the checks found,** each `text` as it is, numbered. With none, say so in one line.
3. **Ask which to change.** A check only says: nothing changes without a yes to that line.

| `check` | After the yes |
|---|---|
| `project-ended`, `project-idle` | the project's Status or its end date, in Notion: the user sets it, or you do after their yes to that write |
| `brief-old` | a proposal with the new summary, decided here (brain-apply) |
| `person-quiet` | a proposal that takes them off the project's people |
| `memory-old` | "Still true": an `add_to_note` proposal on that memory, `content` `Still true on <D Mon YYYY>.`, with the session key as its `source` and `passages`, applied as [memory.md](memory.md) §3.3 says: its date is then today's. Not true any more: the new rule replaces it (memory.md §5) |

The list is for this chat: never save it or send it to Notion.

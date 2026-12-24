# Numbering and names

```text
docs/
  README.md                 the index, in reading order
  finance/                  a domain: no number
    README.md
    00-overview/            a large domain has folders that step by ten
    10-money-in/
      01-checkout.md        pages count 01, 02, 03 in reading order
      02-capture.md
    20-ledger/
  storage/                  a small domain has pages only
    01-storage-map.md
```

| Level                         | Rule                                          | Why                                                      |
| ----------------------------- | --------------------------------------------- | -------------------------------------------------------- |
| Folder directly under `docs/` | No number                                     | Domains have no reading order; the index gives one       |
| Folder inside a domain        | `00`, `10`, `20`; a later one may sit between | A new folder can become `15` without renaming the others |
| Page                          | `01`, `02`, `03`, with no gap or duplicate    | The file list shows the reading order                    |
| `README.md`                   | No number                                     | It is the index of its folder                            |

- **Lowercase kebab-case**, and the name says the subject: `04-refund-cascade.md`, not `04-details.md`.
- **No dates in names.** Git and the frontmatter hold dates.
- **At most two levels of folders** under a domain name. Deeper trees hide pages.
- **Use folders only when a domain has more than about 12 pages.**
- **A page used on its own** (one that no reading order needs) may have no number.
- **A rename breaks links.** When you remove, add or rename a numbered page, renumber the rest and update every link in the same commit, comments and tests included: `git grep -n '<old name>'`. A folder added later between two others takes a free number (`15`), and nothing else is renamed.
- **Headings are links too.** Before you change a heading, search for its anchor.

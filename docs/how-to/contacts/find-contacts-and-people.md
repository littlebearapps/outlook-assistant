---
title: "How to Find Contacts and People"
description: "Search your contacts, organisational directory, and recent communications to find people quickly."
tags: [outlook-assistant, contacts, how-to]
---

# How to Find Contacts and People

Find people across your personal contacts, company directory, and recent email history using two different search tools.

## Search by Relevance (People API)

The `search-people` tool searches broadly — your contacts, organisational directory, and people you've recently communicated with:

> "Find Sarah from marketing"

```
tool: search-people
params:
  query: "Sarah"
```

> "Who do I know at Contoso?"

```
tool: search-people
params:
  query: "Contoso"
  count: 10
```

Results are ranked by relevance — people you interact with frequently appear first.

## Search Your Contact Book

The `manage-contact` tool searches only your personal contacts:

> "Search my contacts for John Smith"

```
tool: manage-contact
params:
  action: "search"
  query: "john smith"
```

`query` can be a name or part of one, a whole email address, or part of one with its `@`, such as `@example.com`. From a pasted `Ann <ann@example.com>`, the address is searched. A name that matches is found by name only, and the result says so.

When Microsoft's own search finds nothing, refuses the request or can't search for part of an address, the server reads your contacts in name order (up to 2,000) and matches names and email addresses itself, which takes longer in a big address book. When it stops at that limit the result says so, and gives the `skip` value to carry on from with `action: "list"`: a match may still be further on. A sign-in, permission, throttling or server failure is reported as an error, never as "Found: 0". When there are more matches than `count` (default 25, up to 50), the result says so too. Only the default Contacts folder is searched.

## List All Contacts

> "Show me all my contacts"

```
tool: manage-contact
params:
  action: "list"
```

Control the number returned:

```
tool: manage-contact
params:
  action: "list"
  count: 100
```

## Which Tool Should I Use?

| Tool | Searches | Best for |
|------|----------|----------|
| `search-people` | Contacts + directory + recent emails | Finding anyone you've interacted with |
| `manage-contact` (search) | Personal contacts only | Looking up saved contact details |

Use `search-people` when you're not sure where the person is — it casts a wider net. Use `manage-contact` when you know the person is in your contact book and want their full details.

## Tips

- `search-people` is read-only, so clients that support MCP annotations can auto-approve it — fast for quick lookups
- People API results include job titles and departments from your organisation's directory
- For managing contacts (create, update, delete), see [Manage Contacts](manage-contacts.md)

## Related

- [Manage Contacts](manage-contacts.md) — create, update, and delete contacts
- [Find Emails](../email/find-emails.md) — search emails from a specific person
- [Tools Reference — search-people](../../quickrefs/tools-reference.md#contacts-2-tools)

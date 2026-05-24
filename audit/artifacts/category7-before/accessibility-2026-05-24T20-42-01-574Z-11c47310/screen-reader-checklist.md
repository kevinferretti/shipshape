# Screen Reader Manual Evidence Checklist

Status: manual_evidence_not_provided

Automated accessibility-tree smoke checks ran, but real screen-reader evidence must be supplied separately for a conformance claim.

Manual pass required before making a WCAG/508 conformance claim:

- NVDA with Firefox or Chrome, or VoiceOver with Safari, can identify page title, landmarks, headings, and current navigation state.
- Login, document list, document detail/editor, issues list, team allocation, team status, and settings routes can be understood without sighted context.
- Dynamic changes such as loading, save status, validation errors, dialogs, command palette, and destructive confirmations are announced.
- Focus order matches visual/task order and focus is returned after dialogs, menus, and transient panels close.
- Keyboard-only operation covers Tab, Shift+Tab, Enter, Space, Escape, and arrow-key behavior where widgets require arrow navigation.
- User-generated document content, issue status, priority, ownership, and relationships expose names/roles/values that are meaningful out of context.

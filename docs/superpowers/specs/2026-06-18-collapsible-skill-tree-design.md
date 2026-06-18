# Collapsible Skill Tree Design

The skill package tree is collapsed at every level by default. Nodes with children use the existing leading icon slot for an expand arrow; leaf rows retain an equal-width empty slot. Clicking an arrow only expands or collapses, while clicking the row label selects the node.

Only executable skills show an unlabeled checkbox at the far right. The checkbox updates enablement without selecting or expanding the row. Overview/category nodes and files have no checkbox. Searching reveals every matching path without changing the saved collapsed state.

The detail panel no longer contains an enable control. Tree rows retain the existing height, vertical padding, indentation step, and inter-row spacing; arrows and checkboxes must fit inside the current row box.

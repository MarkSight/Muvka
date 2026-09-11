import io

p = "src/components/settings/SettingsModal.tsx"
lines = io.open(p, encoding="utf-8").read().split("\n")
start = next(i for i, l in enumerate(lines) if l.startswith("function ConnectionsSection() {"))
end = next(
    i
    for i, l in enumerate(lines)
    if l.startswith("/**") and "Per-connection scheduler pool limits" in lines[i + 1]
)
print("splice", start + 1, end)

new_block = io.open("new_connections_block.tsx", encoding="utf-8").read()
lines[start:end] = new_block.split("\n")
io.open(p, "w", encoding="utf-8", newline="").write("\n".join(lines))
print("spliced ok")

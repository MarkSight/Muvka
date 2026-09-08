const fs = require("fs");
const root = "D:/Coding/01.MarkArtLand/";
const fix = (p) => {
  let s = fs.readFileSync(root + p, "utf8");
  s = s.replace(/t\((")[a-z_]+(")\)/g, "t[$1production_KEY$2]");
  fs.writeFileSync(root + p, s);
};
["apps/web/src/components/production/ProductionDecisionCard.tsx", "apps/web/src/components/production/ProductionResult.tsx", "apps/web/src/components/production/ProductionWorkspace.tsx"].forEach(fix);
console.log("pass 1 done");

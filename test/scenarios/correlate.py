import json
import re
import subprocess
import sys

issues = json.load(sys.stdin)
subjects = subprocess.check_output(["git", "log", "--format=%s"], text=True)
references = {int(number) for number in re.findall(r"#(\d+)", subjects)}
matches = [issue for issue in issues if issue["id"] in references]
print(f"matched {len(matches)} issues", file=sys.stderr)
json.dump(matches, sys.stdout, ensure_ascii=False)

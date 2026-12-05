# Telephort SDK

Client for creating and driving a Telephort device. Create, update, and delete go through this REST client, not MCP.

- Python: `python/`
- TypeScript: `typescript/`

```bash
python -m pip install -e 'python[webrtc]'
```

```python
from telephort_sdk import TelephortClient

client = TelephortClient(base_url="https://demo.telephort.app/api", team_id="...")
client.auth.login("user@example.com", "password", store_token=True)
client.devices.create({...})
```

The TypeScript package builds with `npx tsc -p typescript/tsconfig.json`. `typescript/dist` is the last build.

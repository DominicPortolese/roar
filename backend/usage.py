import asyncio
import json
import logging
import os
from collections import Counter
from datetime import UTC, datetime
from time import time
from typing import Literal
from urllib.parse import urlencode
from urllib.request import Request, urlopen

UsageEvent = Literal['Visit', 'DailyBrowser', 'SoloStarted', 'PrivateStarted', 'QuickPlayStarted']


class UsageMetrics:
    def __init__(self, resource: str, region: str):
        self.url = f'https://{region}.monitoring.azure.com{resource}/metrics'
        self.minutes: dict[datetime, Counter[UsageEvent]] = {}
        self.token = ''
        self.expiry = 0

    def record(self, event: UsageEvent):
        minute = datetime.now(UTC).replace(second=0, microsecond=0)
        self.minutes.setdefault(minute, Counter())[event] += 1

    def access_token(self) -> str:
        if self.expiry <= time() + 60:
            query = urlencode({'api-version': '2019-08-01', 'resource': 'https://monitoring.azure.com/'})
            identity = Request(f'{os.environ["IDENTITY_ENDPOINT"]}?{query}', headers={
                'X-IDENTITY-HEADER': os.environ['IDENTITY_HEADER'],
            })
            with urlopen(identity, timeout=4) as response:
                token = json.load(response)
            self.token = token['access_token']
            self.expiry = int(token['expires_on'])
        return self.token

    def publish(self, minutes: dict[datetime, Counter[UsageEvent]]):
        headers = {'Content-Type': 'application/json', 'Authorization': f'Bearer {self.access_token()}'}
        for minute, counts in minutes.items():
            payload = {'time': minute.isoformat(), 'data': {'baseData': {
                'namespace': 'Roar', 'metric': 'Usage', 'dimNames': ['Event'],
                'series': [{'dimValues': [event], 'min': 1, 'max': 1, 'sum': count, 'count': count}
                           for event, count in counts.items()],
            }}}
            with urlopen(Request(self.url, data=json.dumps(payload).encode('utf-8'), headers=headers), timeout=4):
                pass

    async def flush(self):
        if not self.minutes:
            return
        minutes, self.minutes = self.minutes, {}
        try:
            await asyncio.to_thread(self.publish, minutes)
        except (OSError, KeyError, ValueError):
            logging.getLogger('uvicorn.error').warning('Could not publish Roar usage counters.')

    async def run(self, stopped: asyncio.Event):
        while not stopped.is_set():
            try:
                await asyncio.wait_for(stopped.wait(), timeout=15)
            except TimeoutError:
                pass
            await self.flush()
        await self.flush()
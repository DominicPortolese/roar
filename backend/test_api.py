import asyncio
import unittest
from pathlib import Path
from unittest.mock import patch
from uuid import uuid4

import httpx

from backend.audio import Score, SignalBaseline, load_references
from backend.game import Game
from backend.main import create_app


class ApiTests(unittest.IsolatedAsyncioTestCase):
    def test_simulation_requires_explicit_enablement(self):
        with patch.dict('os.environ', {'ROAR_LOCAL_TEST_MODE': ''}):
            with self.assertRaisesRegex(RuntimeError, 'ROAR_LOCAL_TEST_MODE'):
                create_app()

    def test_deployment_rejects_invalid_origin_and_unapproved_provider(self):
        with patch.dict('os.environ', {'ROAR_DEPLOYED': '1', 'ROAR_FRONTEND_ORIGIN': 'https://*'}):
            with self.assertRaisesRegex(RuntimeError, 'exact HTTPS frontend origin'):
                create_app()
        for mode in ('yamnet', 'simulated'):
            with self.subTest(mode=mode), patch.dict('os.environ', {'ROAR_DEPLOYED': '1',
                                                                   'ROAR_FRONTEND_ORIGIN': 'https://roar.example.test',
                                                                   'ROAR_MODE': mode}):
                with self.assertRaisesRegex(RuntimeError, 'requires ROAR_MODE=baseline'):
                    create_app()

    def test_deployment_can_explicitly_select_contrast(self):
        config = {'ROAR_DEPLOYED': '1', 'ROAR_FRONTEND_ORIGIN': 'https://roar.example.test',
                  'ROAR_MODE': 'yamnet-contrast', 'ROAR_LOCAL_TEST_MODE': '0', 'ROAR_ROUNDS': '10'}
        with patch.dict('os.environ', config), patch('backend.yamnet.YamnetContrastProvider',
                                                     return_value=SignalBaseline()) as contrast:
            create_app()
        self.assertEqual(len(contrast.call_args.args[1]), 10)
        self.assertEqual(len({asset.animal for asset in contrast.call_args.args[1]}), 8)

    async def test_solo_scores_recordings_without_creating_a_room(self):
        with patch.dict('os.environ', {'ROAR_MODE': 'baseline', 'ROAR_LOCAL_TEST_MODE': '0'}):
            app = create_app()
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url='http://test') as client:
            path = '/api/rooms/solo'
            prompts = (await client.get(path)).json()['prompts']
            self.assertEqual(len({prompt['id'] for prompt in prompts}), 10)
            self.assertEqual(len({prompt['animal'] for prompt in prompts}), 8)
            index = prompts[0]['id']
            clip = await client.get(f'{path}/reference/{index}')
            headers = {'Content-Type': 'audio/wav'}
            self.assertEqual(clip.headers['content-type'], 'audio/wav')
            invalid = await client.post(f'{path}/score/{index}', headers=headers, content=b'invalid')
            self.assertEqual(invalid.status_code, 422)
            for raw, awarded in ((49, 0), (50, 50)):
                with patch.object(SignalBaseline, 'score', return_value=Score(raw, raw / 100)) as score:
                    result = await client.post(f'{path}/score/{index}', headers=headers, content=clip.content)
                self.assertEqual(result.json(), {'points': awarded})
                score.assert_called_once()
            self.assertEqual((await client.get(f'{path}/reference/-1')).status_code, 404)
            self.assertEqual((await client.get(f'{path}/replay/1/solo')).status_code, 422)

    async def test_deployed_readiness_and_exact_origin_preflight(self):
        origin = 'https://roar.example.test'
        config = {'ROAR_DEPLOYED': '1', 'ROAR_MODE': 'baseline', 'ROAR_FRONTEND_ORIGIN': origin,
                  'ROAR_LOCAL_TEST_MODE': '0', 'ROAR_ROUNDS': '10'}
        with patch.dict('os.environ', config):
            transport = httpx.ASGITransport(app=create_app())
        async with httpx.AsyncClient(transport=transport, base_url='http://test') as client:
            readiness = await client.get('/healthz')
            self.assertEqual(readiness.status_code, 204)
            self.assertEqual(readiness.content, b'')
            preflight = {'Access-Control-Request-Method': 'POST',
                         'Access-Control-Request-Headers': 'content-type,x-roar-session,x-roar-host'}
            allowed = await client.options('/api/rooms', headers={**preflight, 'Origin': origin})
            self.assertEqual(allowed.status_code, 200)
            self.assertEqual(allowed.headers['access-control-allow-origin'], origin)
            self.assertNotIn('access-control-allow-credentials', allowed.headers)
            denied = await client.options('/api/rooms', headers={**preflight, 'Origin': f'{origin}.invalid'})
            self.assertEqual(denied.status_code, 400)
            self.assertNotIn('access-control-allow-origin', denied.headers)
            invalid = await client.post('/api/rooms', headers={'Origin': origin}, json={})
            self.assertEqual(invalid.status_code, 422)
            self.assertEqual(invalid.headers['access-control-allow-origin'], origin)

    async def test_usage_counts_only_supported_events_and_successful_starts(self):
        origin = 'https://roar.example.test'
        config = {'ROAR_DEPLOYED': '1', 'ROAR_MODE': 'baseline', 'ROAR_FRONTEND_ORIGIN': origin,
                  'ROAR_LOCAL_TEST_MODE': '0', 'ROAR_USAGE_METRICS_RESOURCE_ID': '/test'}
        with patch.dict('os.environ', config), patch('backend.main.UsageMetrics') as usage:
            transport = httpx.ASGITransport(app=create_app())
            record = usage.return_value.record
        async with httpx.AsyncClient(transport=transport, base_url='http://test') as client:
            rooms = '/api/rooms'
            visit = f'{rooms}/usage'
            self.assertEqual((await client.post(f'{visit}/new-browser')).status_code, 403)
            self.assertEqual((await client.post(f'{visit}/unrecognized', headers={'Origin': origin})).status_code, 422)
            record.assert_not_called()
            for event in ('new-browser', 'visit'):
                self.assertEqual((await client.post(f'{visit}/{event}', headers={'Origin': origin})).status_code, 204)

            self.assertEqual((await client.get(f'{rooms}/solo')).status_code, 200)
            host = (await client.post(rooms, json={'name': 'Host'})).json()
            private_start = f"{rooms}/{host['code']}/host"
            start = {'action': 'start', 'round': 0}
            self.assertEqual((await client.post(private_start, headers={'X-Roar-Host': 'wrong'}, json=start)).status_code, 403)
            self.assertEqual((await client.post(private_start, headers={'X-Roar-Host': host['hostToken']}, json=start)).status_code, 204)

            first, second = [(await client.post(f'{rooms}/quick-play', json={'name': name})).json()
                             for name in ('First', 'Second')]
            quick_start = f"{rooms}/{first['code']}/vote-start"
            for player in (first, first, second):
                result = await client.post(quick_start, headers={'X-Roar-Session': player['playerToken']})
                self.assertEqual(result.status_code, 204)

        self.assertEqual([entry.args for entry in record.call_args_list], [
            ('Visit',), ('DailyBrowser',), ('Visit',), ('SoloStarted',), ('PrivateStarted',), ('QuickPlayStarted',),
        ])

    async def test_concurrent_submissions_and_reference_access(self):
        transport = httpx.ASGITransport(app=create_app(Game(rounds=1)))
        async with httpx.AsyncClient(transport=transport, base_url='http://test') as client:
            created = await client.post('/api/rooms', json={'name': 'Host'})
            self.assertEqual(created.status_code, 201)
            host = created.json()
            room = f"/api/rooms/{host['code']}"
            guest = (await client.post(f'{room}/join', json={'name': 'Guest'})).json()
            host_session = {'X-Roar-Session': host['playerToken']}
            guest_session = {'X-Roar-Session': guest['playerToken']}
            self.assertEqual((await client.get(room)).status_code, 422)
            self.assertEqual((await client.get(f'{room}/reference/1', headers=guest_session)).status_code, 404)
            started = await client.post(f'{room}/host', headers={'X-Roar-Host': host['hostToken']},
                                        json={'action': 'start', 'round': 0})
            self.assertEqual(started.status_code, 204)
            reference = await client.get(f'{room}/reference/1', headers=guest_session)
            self.assertEqual(reference.headers['content-type'], 'audio/wav')
            self.assertTrue(reference.content.startswith(b'RIFF'))
            outsider = await client.get(f'{room}/reference/1', headers={'X-Roar-Session': 'outsider'})
            self.assertEqual(outsider.status_code, 403)
            submission = {'round': 1, 'fixture': 'standard'}
            responses = await asyncio.gather(*(
                client.post(f'{room}/submit', headers=headers, json=submission)
                for headers in (host_session, host_session, guest_session)
            ))
            self.assertEqual(sorted(result.status_code for result in responses), [204, 204, 409])
            snapshot = (await client.get(room, headers=guest_session)).json()
            self.assertEqual(snapshot['phase'], 'finished')
            self.assertEqual([(player['rank'], player['total']) for player in snapshot['players']], [(1, 75), (1, 75)])

    async def test_multiplayer_ballot_reveals_ratings_without_calling_provider_if_untied(self):
        manifest = Path(__file__).resolve().parent.parent / 'audio' / 'edited-manifest.json'
        reference = load_references(manifest)[0]
        game = Game(rounds=1, references=(reference,))
        host = game.create('Host')
        code = host['code']
        guest = game.join(code, 'Guest')
        host_headers = {'X-Roar-Session': host['playerToken']}
        guest_headers = {'X-Roar-Session': guest['playerToken']}
        game.host_action(code, host['hostToken'], 'start', 0)
        for player in (host, guest):
            game.submit(code, player['playerToken'], 1, reference.playback)
        transport = httpx.ASGITransport(app=create_app(game))
        async with httpx.AsyncClient(transport=transport, base_url='http://test') as client:
            path = f'/api/rooms/{code}'
            vote = f'{path}/vote-attempt'
            ballot = {'round': 1, 'memberId': guest['playerId'], 'tier': 'perfect'}
            self.assertEqual((await client.post(vote, json=ballot)).status_code, 422)
            self.assertEqual((await client.post(vote, json=ballot, headers={'X-Roar-Session': 'outsider'})).status_code, 403)
            self.assertEqual((await client.post(vote, json={**ballot, 'tier': 'what'}, headers=host_headers)).status_code, 422)
            self.assertEqual((await client.post(vote, json=ballot, headers=host_headers)).status_code, 204)
            snapshot = (await client.get(path, headers=guest_headers)).json()
            self.assertEqual(snapshot['phase'], 'voting')
            self.assertTrue(all(player['points'] is None for player in snapshot['players']))
            self.assertEqual((await client.post(vote, json={**ballot, 'memberId': host['playerId'], 'tier': 'good'},
                                                headers=guest_headers)).status_code, 204)
            snapshot = (await client.get(path, headers=host_headers)).json()
            self.assertEqual(snapshot['phase'], 'finished')
            self.assertEqual([(player['points'], player['roundRank']) for player in snapshot['players']], [(90, 1), (60, 2)])
            self.assertFalse(snapshot['tiebreakUsed'])
            self.assertIsNone(game.take_scoring_work())

    async def test_voice_signaling_is_scoped_to_the_live_round_and_recipient(self):
        manifest = Path(__file__).resolve().parent.parent / 'audio' / 'edited-manifest.json'
        reference = load_references(manifest)[0]
        now = [0]
        game = Game(rounds=1, references=(reference,), clock=lambda: now[0])
        host = game.create('Host')
        code = host['code']
        guest = game.join(code, 'Guest')
        listener = game.join(code, 'Listener')
        outsider = game.create('Outsider')
        sender, recipient = sorted((host, guest), key=lambda player: player['playerId'])
        join_ids = {player['playerId']: str(uuid4()) for player in (host, guest, listener, outsider)}
        transport = httpx.ASGITransport(app=create_app(game))
        async with httpx.AsyncClient(transport=transport, base_url='http://test') as client:
            async def sync(player, round_no=1, **update):
                return await client.post(f'/api/rooms/{code}/voice/{round_no}',
                                         headers={'X-Roar-Session': player['playerToken']},
                                         json={'joinId': join_ids[player['playerId']], **update})

            self.assertEqual((await sync(sender)).status_code, 404)
            game.host_action(code, host['hostToken'], 'start', 0)
            self.assertEqual((await sync(sender)).status_code, 404)
            for player in (host, guest, listener):
                game.submit(code, player['playerToken'], 1, reference.playback)
            self.assertEqual((await sync(outsider)).status_code, 403)
            self.assertEqual((await sync(sender, round_no=2)).status_code, 404)
            for player in (sender, recipient, listener):
                self.assertEqual((await sync(player)).status_code, 200)
            self.assertEqual((await sync(sender, joinId=str(uuid4()))).status_code, 409)
            target = recipient['playerId']
            signal = {'target': target, 'joinId': join_ids[target], 'type': 'offer', 'sdp': 'v=0\r\n'}
            stale = await sync(sender, descriptions=[{**signal, 'joinId': str(uuid4())}])
            self.assertEqual(stale.status_code, 200)
            self.assertTrue(all(peer['description'] is None for peer in (await sync(recipient)).json()['peers']))
            self.assertEqual((await sync(sender, descriptions=[signal])).status_code, 200)
            self.assertTrue(all(peer['description'] is None for peer in (await sync(listener)).json()['peers']))
            incoming = (await sync(recipient)).json()['peers']
            self.assertEqual(next(peer for peer in incoming if peer['id'] == sender['playerId'])['description'],
                             {'type': 'offer', 'sdp': 'v=0\r\n'})
            game.leave(code, listener['playerToken'])
            self.assertEqual(len((await sync(recipient)).json()['peers']), 1)
            now[0] = 10
            self.assertEqual((await sync(recipient)).json()['peers'], [])
            game.host_action(code, host['hostToken'], 'end', 1)
            self.assertEqual((await sync(recipient)).status_code, 404)
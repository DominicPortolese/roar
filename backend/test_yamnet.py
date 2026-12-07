import unittest

from backend.yamnet import contrast_score


class ContrastScoreTests(unittest.TestCase):
    def test_high_similarity_without_discrimination_is_neutral(self):
        self.assertEqual(contrast_score(0.99, 0.99).points, 50)
        self.assertEqual(contrast_score(1, 1).points, 50)

    def test_score_prefers_target_only_when_it_is_closer(self):
        self.assertGreater(contrast_score(0.99, 0.97).points, 50)
        self.assertLess(contrast_score(0.97, 0.99).points, 50)
        self.assertEqual(contrast_score(1, 0.99).points, 100)
        self.assertEqual(contrast_score(0.99, 1).points, 0)
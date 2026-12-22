"""Run with: python -m unittest test_app (needs the service's requirements)."""
import asyncio
import unittest

from app import ParseIngredientsRequest, parse_ingredients


def parse(*lines):
    response = asyncio.run(parse_ingredients(ParseIngredientsRequest(ingredients=list(lines))))
    return response.results if hasattr(response, "results") else response["results"]


class KeepsWhatTheParserFound(unittest.TestCase):
    def test_size_stays_in_the_name(self):
        r = parse("2 large eggs", "1 medium onion, chopped")
        self.assertEqual((r[0].quantity, r[0].name), (2, "large eggs"))
        self.assertEqual(r[1].name, "medium onion")
        self.assertEqual(r[1].notes, "chopped")

    def test_an_abbreviation_filed_as_size_is_not_lost(self):
        r = parse("3 sq. unsweetened chocolate")[0]
        self.assertEqual(r.quantity, 3)
        self.assertIn("sq.", r.name)
        self.assertIn("unsweetened chocolate", r.name)

    def test_a_second_amount_goes_in_the_notes(self):
        r = parse("1 can (8 oz.) Cream style corn")[0]
        self.assertEqual((r.quantity, r.unit, r.name), (1, "can", "Cream style corn"))
        self.assertIn("8 oz", r.notes)

    def test_plain_lines_are_unchanged(self):
        r = parse("2 cups flour", "1 tsp salt")
        self.assertEqual((r[0].quantity, r[0].unit, r[0].name, r[0].notes), (2, "cup", "flour", None))
        self.assertEqual((r[1].quantity, r[1].unit, r[1].name), (1, "teaspoon", "salt"))


if __name__ == "__main__":
    unittest.main()

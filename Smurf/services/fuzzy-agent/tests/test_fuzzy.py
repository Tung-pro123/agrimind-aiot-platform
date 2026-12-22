import unittest
from src.fuzzy.agent import FuzzyAgent

class TestFuzzyAgent(unittest.TestCase):
    def setUp(self):
        # Khởi tạo FuzzyAgent cho mỗi test case
        self.fuzzy_agent = FuzzyAgent()

    def test_process_very_dry_hot(self):
        # Test Rule R_CTL_01: Very Dry, High tank, Low/Medium solar -> High flow
        data = {
            'soil_moisture': 5,      # Very Dry
            'level': 80,             # High
            'lux': 1000,             # Low
            'temperature': 25,
            'ph': 7.0,
            'power': 0, # Pump stopped
            'flow_rate': 0
        }
        result = self.fuzzy_agent.process(data)
        
        self.assertEqual(result['rule_id'], 'R_CTL_01')
        self.assertIn('High', result['decision_reason'])

    def test_process_optimal_normal(self):
        # Test Rule R_CTL_00: Optimal moisture & Normal temp -> Zero flow, Off power
        data = {
            'soil_moisture': 67,     # Optimal peak
            'temperature': 25,       # Normal peak
            'lux': 10000,
            'level': 100,
            'ph': 7.0,
            'power': 800,
            'flow_rate': 40
        }
        result = self.fuzzy_agent.process(data)
        
        self.assertEqual(result['rule_id'], 'R_CTL_00')
        self.assertEqual(result['action_type'], 'Control')

    def test_anomaly_pump_overload(self):
        # Test Rule R_ANO_05: Pump Overload -> Anomaly
        data = {
            'power': 1180, # Near the overload peak in watts
        }
        result = self.fuzzy_agent.process(data)
        
        self.assertEqual(result['rule_id'], 'R_ANO_05')
        self.assertEqual(result['action_type'], 'Anomaly')
        self.assertIn('Zero', result['decision'])

    def test_process_missing_data(self):
        # Test when input data is missing (fallback to safe defaults)
        data = {}
        result = self.fuzzy_agent.process(data)
        self.assertIn('fuzzy_outputs', result)
        self.assertIsNotNone(result['fuzzy_outputs']['pump_flow'])

if __name__ == '__main__':
    unittest.main()

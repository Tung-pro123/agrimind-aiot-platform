import ast
import re
from skfuzzy import control as ctrl

COMPARISON = re.compile(r"([a-zA-Z_0-9]+)\s*(?:==|IS|=)\s*['\"]([^'\"]+)['\"]")


def evaluate_expression(expression, resolve):
    terms = {}

    def register(match):
        name = f"term_{len(terms)}"
        terms[name] = resolve(*match.groups())
        return name

    def walk(node):
        if isinstance(node, ast.Name) and node.id in terms:
            return terms[node.id]
        if isinstance(node, ast.BinOp):
            if isinstance(node.op, ast.BitAnd):
                return walk(node.left) & walk(node.right)
            if isinstance(node.op, ast.BitOr):
                return walk(node.left) | walk(node.right)
        raise ValueError("Unsupported fuzzy rule expression")

    text = COMPARISON.sub(register, expression).replace(" OR ", " | ").replace(" AND ", " & ")
    return walk(ast.parse(text.strip(), mode="eval").body)


class FuzzyRuleParser:
    """
    Trình phân tích (Parser) để dịch các chuỗi văn bản tự nhiên thành luật logic mờ (skfuzzy Rules).
    Ví dụ: IF soil_moisture == 'Very Dry' OR temperature == 'Hot' THEN flow_rate = 'High'
    """
    def __init__(self, agent):
        # Lưu tham chiếu tới FuzzyAgent để truy xuất các biến Antecedent/Consequent
        self.agent = agent

    def parse_rule(self, rule_str):
        if not isinstance(rule_str, str):
            return None
        raw_rule = rule_str
        if ": IF " in rule_str:
            _, rule_str = rule_str.split(": IF ", 1)
            rule_str = "IF " + rule_str
            
        if not rule_str.startswith("IF "):
            return None
        
        parts = rule_str[3:].split(" THEN ")
        if len(parts) != 2:
            return None
            
        ant_str, cons_str = parts[0], parts[1]
        
        # Parse antecedent
        ant_expr = self._parse_antecedent(ant_str)
        if ant_expr is None:
            return None
            
        # Parse consequent
        cons_list = self._parse_consequent(cons_str)
        if not cons_list:
            return None
            
        if len(cons_list) == 1:
            cons_list = cons_list[0]
            
        # Dùng chuỗi gốc làm label
        return ctrl.Rule(ant_expr, cons_list, label=raw_rule)

    def _parse_antecedent(self, expression):
        def resolve(variable, term):
            antecedent = getattr(self.agent, variable, None)
            if not isinstance(antecedent, ctrl.Antecedent):
                raise ValueError("Unknown fuzzy input")
            return antecedent[term]

        try:
            return evaluate_expression(expression, resolve)
        except (ValueError, KeyError, SyntaxError, RecursionError):
            return None

    def _parse_consequent(self, expression):
        consequents = []
        for part in expression.replace(" AND ", ",").split(","):
            match = COMPARISON.fullmatch(part.strip())
            if not match:
                return []
            variable, term = match.groups()
            consequent = getattr(self.agent, variable, None)
            if not isinstance(consequent, ctrl.Consequent) or term not in consequent.terms:
                return []
            consequents.append(consequent[term])
        return consequents

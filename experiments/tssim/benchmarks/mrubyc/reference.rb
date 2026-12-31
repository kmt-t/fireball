# Sum the squares of 1..100, exercising bytecode calls and array allocation.
def sum_squares(n)
  terms = []
  i = 1
  while i <= n
    terms << i * i
    i += 1
  end
  sum = 0
  while i > 1
    sum += terms.pop
    i -= 1
  end
  sum
end

puts sum_squares(100)

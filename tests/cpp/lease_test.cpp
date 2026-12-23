#include "lease.h"

#include <cstdlib>
#include <iostream>

namespace {

int g_failed = 0;

void Expect(bool ok, const char* what) {
  if (ok) return;
  std::cerr << "FAIL " << what << "\n";
  ++g_failed;
}

}  // namespace

int main() {
  LeaseTable status;
  Expect(!status.Current("abc", 1), "no implicit lease");
  Expect(status.Hold("abc", "active", 100, 2).ok, "known owner");
  Expect(status.Current("abc", 100) && !status.Current("xyz", 101), "only the owner");
  Expect(!status.Current("abc", 102), "a read cannot extend the lease");
  Expect(status.Hold("def", "active", 100, 103).ok, "new owner");
  status.Retire();
  Expect(!status.Current("def", 104) && !status.Current("", 104), "desktop retires old evidence");
  LeaseTable table;
  Expect(table.Check("", true, 0).ok, "a write with nobody holding is allowed");
  Expect(!table.View(0).held, "that write does not take a lease");

  Expect(table.Check("aaa", true, 10).ok, "the first leased write adopts the lease");
  Expect(table.View(10).held, "the adopted lease is visible");
  auto foreign = table.Check("bbb", true, 20);
  Expect(!foreign.ok && foreign.error == "busy" && foreign.holder == "别人", "a different lease is busy");
  Expect(table.Check("", false, 30).ok, "a read is allowed while a lease is held");
  Expect(table.View(30).held, "a read does not drop the lease");

  Expect(!table.Hold("ccc", "", 1000, 35).ok, "an unnamed hold cannot take an adopted lease");
  Expect(table.Hold("aaa", "甲", 1000, 40).ok, "the same lease can be held again");
  Expect(table.View(40).client == "甲", "hold records the client");
  auto other = table.Hold("bbb", "乙", 1000, 50);
  Expect(!other.ok && other.holder == "甲", "a second hold is busy");
  Expect(!table.Release("bbb", 60).ok, "the wrong lease cannot release");
  Expect(table.Release("aaa", 70).ok, "the holder can release");
  Expect(!table.View(70).held, "release clears the lease");

  Expect(table.Hold("aaa", "甲", 1000, 1000).ok, "hold again");
  Expect(table.View(1999).held, "just inside the idle window");
  Expect(table.View(1999).idle_s == 0, "idle under a second stays 0");
  Expect(!table.View(2000).held, "the idle window drops the lease");
  Expect(!table.Release("aaa", 2000).ok, "a dropped lease is already gone");
  Expect(table.Check("", true, 2000).ok, "a write is free after the lease drops");

  Expect(table.Hold("aaa", "甲", 5000, 3000).ok, "hold for a touch test");
  Expect(table.Check("aaa", true, 7000).ok, "the holder's write is allowed");
  Expect(table.View(7000).idle_s == 0, "the write refreshes the idle timer");
  Expect(table.Check("aaa", false, 11000).ok, "the holder's read is allowed");
  Expect(table.View(12000).held, "the matching read refreshes the timer");
  Expect(!table.View(16000).held, "idle is measured from the last touch");

  Expect(table.Check("stale", true, 20000).ok, "a stale lease is adopted by a bare write");
  Expect(table.Hold("fresh", "gateway", 1000, 20100).ok, "a named hold takes over an adopted lease");
  Expect(table.View(20100).client == "gateway", "the named holder is recorded");
  Expect(!table.Check("stale", true, 20200).ok, "the stale lease is now refused");
  Expect(table.Check("fresh", true, 20300).ok, "the new holder can write");

  table.Retire();
  Expect(!table.View(21000).held, "freezing retires the lease");
  Expect(!table.Hold("fresh", "gateway", 1000, 21100).ok, "delayed hold refused");
  Expect(!table.Hold("aaa", "甲", 1000, 21200).ok, "previous lease stays retired");
  Expect(!table.Check("", true, 21300).ok && !table.Check("fresh", true, 21400).ok, "no implicit adoption");
  Expect(!table.Hold("new", "", 1000, 21500).ok, "bare hold cannot resume");
  Expect(table.Hold("new", "gateway", 1000, 21600).ok, "fresh registered lease");
  Expect(table.Check("new", true, 21700).ok, "fresh holder can write");
  Expect(!table.Check("fresh", true, 23000).ok, "expiry does not restore implicit adoption");

  if (g_failed) {
    std::cerr << g_failed << " failed\n";
    return 1;
  }
  return 0;
}
